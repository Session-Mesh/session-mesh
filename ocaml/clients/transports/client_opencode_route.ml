(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type route = { session : string; activity : [ `Idle | `Running | `Pending ] option }

module Proc = Client_proc
module Env = Account_context.Make (Proc)

let process_environment pid selected =
  match Env.process_environment ~proc_root:"/proc" ~pid ~selected with
  | Ok (values, binding) -> Some (values, binding)
  | Error _ -> None

(* ------------------------------------------------- read_opencode_route *)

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
