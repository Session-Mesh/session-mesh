(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-claude-wake: one request on standard input, one answer on standard
   output (Mesh_claude_wake_request). Exit 0 with an answer, 2 for a request it
   refuses. *)

let run _args =
  let text = In_channel.input_all stdin in
  match Mesh_claude_wake_request.decode text with
  | Error reason ->
      prerr_endline ("mesh-claude-wake: " ^ reason);
      exit 2
  | Ok request ->
      print_string
        (Yojson.Safe.to_string (Mesh_claude_wake_request.run request));
      print_newline ()
