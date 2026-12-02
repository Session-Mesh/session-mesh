(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A reporter for the resume listener's tests: [resume_client SOCKET DELAY TEXT] connects, waits DELAY seconds, sends
   TEXT (as is), then prints what the listener answers until it closes the connection. *)

let () =
  let address = Sys.argv.(1) and delay = float_of_string Sys.argv.(2) and text = Sys.argv.(3) in
  let socket = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Unix.connect socket (Unix.ADDR_UNIX address);
  Unix.sleepf delay;
  (try ignore (Unix.write_substring socket text 0 (String.length text)) with Unix.Unix_error _ -> ());
  let chunk = Bytes.create 64 in
  let rec read () =
    match Unix.read socket chunk 0 64 with
    | 0 -> ()
    | k ->
        print_string (Bytes.sub_string chunk 0 k);
        read ()
    | exception Unix.Unix_error _ -> ()
  in
  read ();
  flush stdout
