(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A host-lifetime journal beside the PTY socket. The snapshot carries only a
   reference: an older listing cannot resurrect an empty state after input.
   Loss of the runtime directory, a partial write, or any mismatch is unknown. *)
type state = Empty | Unknown | Interacted

type t = { path : string; identity : Yojson.Safe.t; mutable state : state }

let member key = function `Assoc fields -> List.assoc_opt key fields |> Option.value ~default:`Null | _ -> `Null

let hex_nonce = function
  | `String s when String.length s = 32 &&
      String.for_all (function '0'..'9' | 'a'..'f' -> true | _ -> false) s -> Some s
  | _ -> None

let directory () =
  match Mesh_platform.runtime_dir () with
  | Error _ -> None
  | Ok runtime -> Some (Filename.dirname (Mesh_platform.socket_path runtime))

let path dir nonce = Filename.concat dir ("first-interaction-" ^ nonce)

let identity ~name ~cwd ~created ~nonce ~account ~revision ~sid =
  `Assoc [ ("name", name); ("cwd", cwd); ("created", created);
           ("nonce", nonce); ("account", account); ("revision", revision); ("sid", sid) ]

let encoded identity state =
  let status = match state with Empty -> "empty" | Unknown -> "unknown" | Interacted -> "interacted" in
  Yojson.Safe.to_string (`Assoc [("identity", identity); ("state", `String status)])

let write fd value =
  let bytes = Bytes.of_string value in
  let rec all offset =
    if offset < Bytes.length bytes then
      let length = Unix.write fd bytes offset (Bytes.length bytes - offset) in
      if length = 0 then raise End_of_file else all (offset + length)
  in
  all 0;
  Unix.fsync fd

let create ~directory:dir ~name ~cwd ~created (meta : Yojson.Basic.t) =
  match hex_nonce (member "nonce" meta), member "first_interaction_sid" meta,
        member "known_agent" meta, member "account_context_revision" meta with
  | Some nonce, `String sid, `String "claude", `String revision
    when sid <> "" && String.length revision = 64 ->
      let identity = identity ~name:(`String name) ~cwd:(`String cwd) ~created:(`Float created)
          ~nonce:(`String nonce)
          ~account:(match member "account" meta with `String account -> `String account | _ -> `Null)
          ~revision:(`String revision) ~sid:(`String sid) in
      let path = path dir nonce in
      let state = if member "first_interaction_empty" meta = `Bool true then Empty else Unknown in
      (try
         let fd = Unix.openfile path [Unix.O_WRONLY; O_CREAT; O_EXCL; O_CLOEXEC] 0o600 in
         Fun.protect ~finally:(fun () -> Unix.close fd) (fun () ->
           Unix.fchmod fd 0o600;
           write fd (encoded identity state));
         Some { path; identity; state }
       with Unix.Unix_error _ | Sys_error _ | End_of_file -> None)
  | _ -> None

let nonce t = member "nonce" t.identity
let sid t = member "sid" t.identity

(* The transition to uncertainty must complete before a byte can reach the
   PTY. If storage fails, the writer refuses the byte. Interrupted writes
   cannot decode as Empty. *)
let transition t state =
  let fd = Unix.openfile t.path [Unix.O_WRONLY; O_TRUNC; O_CLOEXEC] 0 in
  Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> write fd (encoded t.identity state));
  t.state <- state

let remove file =
  try Unix.unlink file; true with
  | Unix.Unix_error (Unix.ENOENT, _, _) -> true
  | Unix.Unix_error _ -> false

let before_input t =
  if t.state = Empty then
    try transition t Unknown with
    | (Unix.Unix_error _ | Sys_error _ | End_of_file) as e ->
        if remove t.path then t.state <- Unknown else raise e
let after_input t =
  if t.state <> Interacted then
    try transition t Interacted with Unix.Unix_error _ | Sys_error _ | End_of_file -> ()

(* A hook accepted by the web process may race the death of the host. The
   exact nonce from the authenticated listing lets the receiver invalidate
   the journal directly when the host can no longer do so. *)
let revoke ?(confirmed = false) ~directory:dir ~name ~created ~nonce () =
  match hex_nonce (`String nonce) with
  | None -> false
  | Some nonce ->
      let file = path dir nonce in
      try
        let record = Yojson.Safe.from_file file in
        let identity = member "identity" record in
        if member "name" identity <> `String name || member "created" identity <> `Float created
           || member "nonce" identity <> `String nonce then false
        else begin
          let previous = member "state" record in
          try
            if previous <> `String "interacted"
               && (confirmed || previous = `String "empty") then
              transition { path = file; identity; state = Unknown }
                (if confirmed then Interacted else Unknown);
            true
          with Unix.Unix_error _ | Sys_error _ | End_of_file -> remove file
        end
      with
      | Sys_error _ -> remove file
      | Yojson.Json_error _ -> true
      | Unix.Unix_error (Unix.ENOENT, _, _) -> true
      | Unix.Unix_error _ -> false

let read ~directory:dir entry =
  let agent = member "agent" entry in
  let revision = match member "account" entry with
    | `Null -> member "default_context_revision" entry
    | _ -> member "account_context_revision" entry in
  match hex_nonce (member "first_interaction_nonce" entry),
        member "type" agent, member "session_id" agent, revision with
  | Some nonce, `String "claude", (`String sid as id), (`String rev as revision)
    when sid <> "" && String.length rev = 64 ->
      let created = match member "created" entry with `Int n -> `Float (float_of_int n) | v -> v in
      let identity = identity ~name:(member "name" entry) ~cwd:(member "cwd" entry) ~created
          ~nonce:(`String nonce) ~account:(member "account" entry) ~revision ~sid:id in
      (try
         let file = path dir nonce in
         let stat = Unix.lstat file in
         if stat.Unix.st_kind <> Unix.S_REG || stat.Unix.st_uid <> Unix.geteuid ()
            || stat.Unix.st_perm land 0o777 <> 0o600 || stat.Unix.st_size > 8192
         then Unknown
         else
           let data = Yojson.Safe.from_file file in
           if data = Yojson.Safe.from_string (encoded identity Empty) then Empty
           else if data = Yojson.Safe.from_string (encoded identity Interacted) then Interacted
           else Unknown
       with Unix.Unix_error _ | Sys_error _ | Yojson.Json_error _ | End_of_file -> Unknown)
  | _ -> Unknown
