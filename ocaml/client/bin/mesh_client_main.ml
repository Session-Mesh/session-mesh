(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The agent hook relay: it never fails, whatever happens (see Event_cli). *)

let read_stdin ~max =
  let buffer = Buffer.create 4096 in
  let chunk = Bytes.create 65536 in
  let rec loop () =
    let wanted = min (Bytes.length chunk) (max - Buffer.length buffer) in
    if wanted > 0 then
      match Unix.read Unix.stdin chunk 0 wanted with
      | 0 -> ()
      | n ->
          Buffer.add_subbytes buffer chunk 0 n;
          loop ()
      | exception Unix.Unix_error (Unix.EINTR, _, _) -> loop ()
  in
  loop ();
  Buffer.contents buffer

(* http.client writes header values as Latin-1: a token with a character beyond U+00FF sends
   nothing (UnicodeEncodeError, swallowed), any other goes out as single bytes. *)
let latin1_of_utf8 text =
  let n = String.length text in
  let buffer = Buffer.create n in
  let rec go i =
    if i >= n then Some (Buffer.contents buffer)
    else
      let b = Char.code text.[i] in
      if b < 0x80 then (
        Buffer.add_char buffer text.[i];
        go (i + 1))
      else if
        (b = 0xC2 || b = 0xC3)
        && i + 1 < n
        && Char.code text.[i + 1] land 0xC0 = 0x80
      then (
        Buffer.add_char buffer
          (Char.chr (((b land 3) lsl 6) lor (Char.code text.[i + 1] land 0x3F)));
        go (i + 2))
      else None
  in
  go 0

let post ~timeout ~port ~token ~body =
  match Option.map Mesh_local_http.session (latin1_of_utf8 token) with
  | Some (Ok auth) ->
      ignore
        (Mesh_local_http.post ~timeout ~json_body:body ~port ~route:"/api/event"
           auth ()
          : Mesh_local_http.outcome)
  | Some (Error _) | None -> ()

let () =
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  let env : Mesh_session_cli.Event_cli.env =
    {
      getenv = (fun name -> Mesh_environment.event_source name);
      read_stdin;
      print =
        (fun line ->
          print_string line;
          print_char '\n';
          flush stdout);
      eprint = prerr_endline;
      now = Unix.gettimeofday;
      monotonic = (fun () -> Mesh_session_cli.Terminal.monotonic ());
      post;
    }
  in
  (try Mesh_session_cli.Event_cli.run env (List.tl (Array.to_list Sys.argv))
   with _ -> ());
  exit 0
