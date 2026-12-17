(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t
type route = { session : string; activity : [ `Idle | `Running | `Pending ] option }

let member = Listing_rows.member

(* dict[key] = value: in place when present, appended otherwise *)
let set key value = function
  | `Assoc fields ->
      if List.mem_assoc key fields then `Assoc (List.map (fun (k, v) -> if k = key then (k, value) else (k, v)) fields)
      else `Assoc (fields @ [ (key, value) ])
  | other -> other

let pop key = function `Assoc fields -> `Assoc (List.remove_assoc key fields) | other -> other

(* ------------------------------------------------------- /proc reads *)

module Proc = struct
  let euid = Unix.geteuid

  let stat path =
    match Unix.stat path with
    | s -> Ok { Account_context.uid = s.Unix.st_uid; dev = s.st_dev; ino = s.st_ino; is_dir = s.st_kind = Unix.S_DIR }
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Error Account_context.Not_found
    | exception Unix.Unix_error _ -> Error Account_context.Other

  let read path ~max =
    match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Error Account_context.Not_found
    | exception Unix.Unix_error _ -> Error Account_context.Other
    | fd ->
        Fun.protect ~finally:(fun () -> Unix.close fd) (fun () ->
            let b = Buffer.create 4096 and chunk = Bytes.create 65536 in
            let rec loop () =
              if Buffer.length b >= max then Ok (Buffer.contents b)
              else
                match Unix.read fd chunk 0 (min 65536 (max - Buffer.length b)) with
                | 0 -> Ok (Buffer.contents b)
                | k ->
                    Buffer.add_subbytes b chunk 0 k;
                    loop ()
                | exception Unix.Unix_error _ -> Error Account_context.Other
            in
            loop ())

  let list_dir path =
    match Sys.readdir path with
    | names -> Ok (Array.to_list names)
    | exception Sys_error _ -> Error Account_context.Other
end

module Env = Account_context.Make (Proc)

let process_environment pid selected =
  match Env.process_environment ~proc_root:"/proc" ~pid ~selected with
  | Ok (values, binding) -> Some (values, binding)
  | Error _ -> None

(* ------------------------------------------------- read_opencode_route *)

(* The process confirms a configured directory. It cannot supply an arbitrary
   directory for the listing to read. Reject glob metacharacters in this root. *)
let claude_profile ~root pid =
  match process_environment pid [ "CLAUDE_CONFIG_DIR" ] with
  | Some (env, binding)
    when List.assoc_opt "CLAUDE_CONFIG_DIR" env = Some root
         && not (Filename.is_relative root)
         && not (String.exists (function '*' | '?' | '[' -> true | _ -> false) root) ->
      Some (root, binding.process_start)
  | _ -> None

external peer_credentials : Unix.file_descr -> int * int = "mesh_front_listing_peer_credentials"

let route_id s =
  let n = String.length s in
  n >= 5 && n <= 100 && String.sub s 0 4 = "ses_"
  && String.for_all (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) (String.sub s 4 (n - 4))

let owned_closed_dir path =
  match Unix.lstat path with
  | s -> s.Unix.st_kind = Unix.S_DIR && s.st_uid = Unix.geteuid () && s.st_perm land 0o077 = 0
  | exception Unix.Unix_error _ -> false

let owned_socket path =
  match Unix.lstat path with
  | s -> s.Unix.st_kind = Unix.S_SOCK && s.st_uid = Unix.geteuid ()
  | exception Unix.Unix_error _ -> false

let read_opencode_route ~address ~pid ~process_start =
  if Filename.is_relative address || not (owned_closed_dir (Filename.dirname address) && owned_socket address) then None
  else
    let socket = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
    Fun.protect ~finally:(fun () -> try Unix.close socket with Unix.Unix_error _ -> ()) @@ fun () ->
    let deadline = Unix.gettimeofday () +. 0.5 in
    let wait_ready ~write =
      let remaining = deadline -. Unix.gettimeofday () in
      remaining > 0.
      &&
      match
        if write then Unix.select [] [ socket ] [] remaining else Unix.select [ socket ] [] [] remaining
      with
      | [], [], _ -> false
      | _ -> true
      | exception Unix.Unix_error (Unix.EINTR, _, _) -> false
    in
    let connected =
      Unix.set_nonblock socket;
      match Unix.connect socket (Unix.ADDR_UNIX address) with
      | () -> true
      | exception Unix.Unix_error ((Unix.EINPROGRESS | Unix.EAGAIN), _, _) ->
          wait_ready ~write:true && (match Unix.getsockopt_error socket with None -> true | Some _ -> false)
      | exception Unix.Unix_error _ -> false
    in
    if not connected then None
    else
      let peer, uid = peer_credentials socket in
      if uid <> Unix.geteuid () || peer <> pid then None
      else
        let wire = Buffer.create 256 and chunk = Bytes.create 256 in
        let rec read () =
          if Buffer.length wire >= 256 || (Buffer.length wire > 0 && Buffer.nth wire (Buffer.length wire - 1) = '\n') then true
          else if not (wait_ready ~write:false) then false
          else
            match Unix.read socket chunk 0 (256 - Buffer.length wire) with
            | 0 -> false
            | k ->
                Buffer.add_subbytes wire chunk 0 k;
                read ()
            | exception Unix.Unix_error ((Unix.EAGAIN | Unix.EINTR), _, _) -> read ()
            | exception Unix.Unix_error _ -> false
        in
        if not (read ()) then None
        else
          let text = Buffer.contents wire in
          match process_environment pid [] with
          | Some (_, b) when b.Account_context.pid = pid && b.process_start = process_start && String.ends_with ~suffix:"\n" text -> (
              match
                Mesh_jsonl_value.decode
                  { Mesh_jsonl_value.max_bytes = 256; max_depth = 1000; invalid_utf8 = Mesh_jsonl_value.Reject }
                  text
              with
              | Ok (`Assoc [ (k1, v1); (k2, v2) ]) when List.sort compare [ k1; k2 ] = [ "activity"; "session" ] -> (
                  let get k = if k1 = k then v1 else v2 in
                  let activity =
                    match get "activity" with
                    | `Null -> Some None
                    | `String "idle" -> Some (Some `Idle)
                    | `String "running" -> Some (Some `Running)
                    | `String "pending" -> Some (Some `Pending)
                    | _ -> None
                  in
                  match (get "session", activity) with
                  | `String session, Some activity when route_id session -> Some { session; activity }
                  | _ -> None)
              | Ok _ | Error _ -> None)
          | Some _ | None -> None

(* ------------------------------------------------- _apply_opencode_routes *)

let apply_opencode_route read entry =
  let agent = member "agent" entry in
  let qualified =
    member "switch_qualified" entry = `Bool true
    && member "type" agent = `String "opencode"
    && member "foreground" agent = `Bool true
  in
  match (qualified, member "pid" agent) with
  | true, `Int pid -> (
      match process_environment pid [ "MESH_OPENCODE_ROUTE_SOCKET" ] with
      | None -> entry
      | Some (values, binding) -> (
          match List.assoc_opt "MESH_OPENCODE_ROUTE_SOCKET" values with
          | None | Some "" -> entry
          | Some address -> (
              let agent = pop "identity_source" (pop "session_id" agent) in
              match read ~address ~pid:binding.Account_context.pid ~process_start:binding.process_start with
              | None -> set "agent" agent entry
              | Some { session; activity } ->
                  let agent = set "identity_source" (`String "opencode_route") (set "session_id" (`String session) agent) in
                  let entry = if activity = Some `Pending then set "switch_waiting_for" (`String "opencode_inbox") entry else entry in
                  let status = member "status" agent in
                  let truthy = match status with `Null | `String "" -> false | _ -> true in
                  let agent =
                    match activity with
                    | Some `Running when status <> `String "waiting" -> set "status" (`String "busy") agent
                    | (None | Some `Pending) when status = `String "idle" -> pop "status" agent
                    | Some `Idle when not truthy -> set "status" (`String "idle") agent
                    | None | Some (`Idle | `Running | `Pending) -> agent
                  in
                  set "agent" agent entry)))
  | _ -> entry

let apply_opencode_routes ?(read = read_opencode_route) entries =
  if Sys.os_type <> "Unix" || not (Sys.file_exists "/proc/self") then entries
  else List.map (apply_opencode_route read) entries

(* ------------------------------------------------ _apply_history_identity *)

type newest_for = kind:string -> cwd:string -> since:float -> exclude:string list -> string option

let history_kinds = [ "gemini"; "agy"; "copilot" ]

let truthy = function `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false | `Float f -> f <> 0. | _ -> true

let apply_history_identity (newest_for : newest_for) mesh =
  let rows = Array.of_list mesh in
  let held = Hashtbl.create 8 in
  let wanting = ref [] in
  Array.iteri
    (fun i entry ->
      match member "agent" entry with
      | `Assoc _ as agent -> (
          let kind = member "type" agent in
          let sid = member "session_id" agent in
          if truthy sid then Hashtbl.add held kind sid
          else
            match kind with
            | `String k when List.mem k history_kinds -> (
                let cwd = if truthy (member "cwd" entry) then member "cwd" entry else member "cwd" agent in
                let started = match member "started" agent with `Int n -> Some (float_of_int n) | `Float f -> Some f | `Bool b -> Some (if b then 1. else 0.) | _ -> None in
                match (cwd, started) with
                | `String c, Some s when c <> "" ->
                    let key = (k, c) in
                    let group = Option.value ~default:[] (List.assoc_opt key !wanting) in
                    wanting := (if group = [] then !wanting @ [ (key, [ (i, s) ]) ] else List.map (fun (k', g) -> if k' = key then (k', g @ [ (i, s) ]) else (k', g)) !wanting)
                | _ -> ())
            | _ -> ())
      | _ -> ())
    rows;
  List.iter
    (fun ((kind, cwd), group) ->
      match group with
      | [ (i, started) ] -> (
          let exclude = List.filter_map (function `String s -> Some s | _ -> None) (Hashtbl.find_all held (`String kind)) in
          match newest_for ~kind ~cwd ~since:(started -. 2.) ~exclude with
          | Some sid when sid <> "" ->
              let agent = member "agent" rows.(i) in
              let agent = set "identity_source" (`String "history_cwd") (set "session_id" (`String sid) agent) in
              rows.(i) <- set "agent" agent rows.(i)
          | Some _ | None -> ())
      | _ -> ())
    !wanting;
  Array.to_list rows
