(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = Lx_protocol

type grant = { session : P.session; rights : P.right list }

type client = {
  client_id : string;
  label : string;
  secret_hash : string;
  paired_at : float;
  grants : grant list;
}

type t = { binding : string; clients : client list }

let empty ~binding = { binding; clients = [] }
let file_version = 1

let binding ~cookie_value =
  Digestif.SHA256.(
    to_hex
      (digest_string ("session-mesh local extension binding v1\n" ^ cookie_value)))

let hash_secret secret = Digestif.SHA256.(to_hex (digest_string secret))

(* Compared against when the id is unknown, so that an unknown id and a wrong
   secret cost the same. *)
let absent_hash = hash_secret "session-mesh: no such local client"

let verify t (credential : P.credential) =
  let candidate = hash_secret credential.secret in
  match
    List.find_opt
      (fun c -> String.equal c.client_id credential.client_id)
      t.clients
  with
  | Some client when Eqaf.equal client.secret_hash candidate -> Some client
  | Some _ -> None
  | None ->
      ignore (Eqaf.equal absent_hash candidate);
      None

let session_to_json (s : P.session) =
  `Assoc [ ("name", `String s.name); ("created", `Float s.created) ]

let to_json t =
  `Assoc
    [
      ("version", `Int file_version);
      ("binding", `String t.binding);
      ( "clients",
        `List
          (List.map
             (fun c ->
               `Assoc
                 [
                   ("client_id", `String c.client_id);
                   ("label", `String c.label);
                   ("secret_sha256", `String c.secret_hash);
                   ("paired_at", `Float c.paired_at);
                   ( "grants",
                     `List
                       (List.map
                          (fun g ->
                            `Assoc
                              [
                                ("session", session_to_json g.session);
                                ( "rights",
                                  `List
                                    (List.map
                                       (fun r -> `String (P.right_to_string r))
                                       g.rights) );
                              ])
                          c.grants) );
                 ])
             t.clients) );
    ]

exception Bad of string

let bad format = Printf.ksprintf (fun s -> raise (Bad s)) format

let field fields key =
  match List.assoc_opt key fields with
  | Some v -> v
  | None -> bad "missing field %S" key

let string_field fields key =
  match field fields key with `String s -> s | _ -> bad "%S is not text" key

let number = function
  | `Float f -> f
  | `Int i -> float_of_int i
  | _ -> bad "a number was expected"

let hex64 s =
  String.length s = 64
  && String.for_all (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false) s

let of_json json =
  match json with
  | `Assoc top -> (
      try
        (match field top "version" with
        | `Int v when v = file_version -> ()
        | _ -> bad "unknown version");
        let binding = string_field top "binding" in
        let clients =
          match field top "clients" with
          | `List items ->
              List.map
                (function
                  | `Assoc c ->
                      let client_id = string_field c "client_id" in
                      let secret_hash = string_field c "secret_sha256" in
                      if not (hex64 secret_hash) then bad "malformed hash";
                      let grants =
                        match field c "grants" with
                        | `List gs ->
                            List.map
                              (function
                                | `Assoc g ->
                                    let session =
                                      match field g "session" with
                                      | `Assoc s ->
                                          {
                                            P.name = string_field s "name";
                                            created = number (field s "created");
                                          }
                                      | _ -> bad "malformed session"
                                    in
                                    let rights =
                                      match field g "rights" with
                                      | `List rs ->
                                          List.map
                                            (function
                                              | `String r -> (
                                                  match P.right_of_string r with
                                                  | Some r -> r
                                                  | None -> bad "unknown right")
                                              | _ -> bad "malformed right")
                                            rs
                                      | _ -> bad "malformed rights"
                                    in
                                    { session; rights }
                                | _ -> bad "malformed grant")
                              gs
                        | _ -> bad "malformed grants"
                      in
                      {
                        client_id;
                        label = string_field c "label";
                        secret_hash;
                        paired_at = number (field c "paired_at");
                        grants;
                      }
                  | _ -> bad "malformed client")
                items
          | _ -> bad "malformed clients"
        in
        Ok { binding; clients }
      with Bad reason -> Error reason)
  | _ -> Error "not a JSON object"

let accepted t =
  let policy, clients =
    List.fold_left
      (fun (policy, clients) c ->
        let policy, kept =
          List.fold_left
            (fun (policy, kept) g ->
              match Lx_grants.grant policy ~client:c.client_id g.session g.rights with
              | Ok policy ->
                  (* the rights as the policy holds them: repeats removed *)
                  ( policy,
                    { g with rights = Lx_grants.rights policy ~client:c.client_id g.session }
                    :: List.filter (fun k -> not (k.session = g.session)) kept )
              | Error _ -> (policy, kept))
            (policy, []) c.grants
        in
        (policy, { c with grants = List.rev kept } :: clients))
      (Lx_grants.empty, []) t.clients
  in
  ({ t with clients = List.rev clients }, policy)

let load ~path ~binding =
  match Unix.lstat path with
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Ok (empty ~binding)
  | exception Unix.Unix_error (e, _, _) -> Error (path ^ ": " ^ Unix.error_message e)
  | st when st.Unix.st_kind <> Unix.S_REG -> Error (path ^ ": not a regular file")
  | st when st.Unix.st_uid <> Unix.geteuid () -> Error (path ^ ": not owned by this user")
  | st when st.Unix.st_perm land 0o077 <> 0 ->
      Error (path ^ ": readable or writable by others")
  | _ -> (
  match In_channel.with_open_bin path In_channel.input_all with
  | exception Sys_error message -> Error message
  | text -> (
      match Yojson.Safe.from_string text with
      | exception Yojson.Json_error message -> Error (path ^ ": " ^ message)
      | json -> (
          match of_json json with
          | Ok t -> Ok t
          | Error reason -> Error (path ^ ": " ^ reason))))

(* The rename is durable only once the directory's entry is on disk: without
   this, a power loss after an acknowledged revocation could bring the
   previous file, and the revoked grant, back. *)
let sync_directory directory =
  match Unix.openfile directory [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error (e, call, _) ->
      Error (Printf.sprintf "%s: %s" call (Unix.error_message e))
  | fd -> (
      match Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> Unix.fsync fd) with
      | () -> Ok ()
      | exception Unix.Unix_error (e, call, _) ->
          Error (Printf.sprintf "%s: %s" call (Unix.error_message e)))

let save ~path t =
  let temporary = path ^ ".tmp" in
  let text = Yojson.Safe.to_string (to_json t) ^ "\n" in
  match
    (try Unix.unlink temporary with Unix.Unix_error (Unix.ENOENT, _, _) -> ());
    let fd =
      Unix.openfile temporary
        [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
        0o600
    in
    Fun.protect
      ~finally:(fun () -> Unix.close fd)
      (fun () ->
        Unix.fchmod fd 0o600;
        let bytes = Bytes.of_string text in
        let rec write off =
          if off < Bytes.length bytes then
            write (off + Unix.write fd bytes off (Bytes.length bytes - off))
        in
        write 0;
        Unix.fsync fd);
    Unix.rename temporary path
  with
  | () -> sync_directory (Filename.dirname path)
  | exception Unix.Unix_error (e, call, _) ->
      (try Unix.unlink temporary with Unix.Unix_error _ -> ());
      Error (Printf.sprintf "%s: %s" call (Unix.error_message e))
