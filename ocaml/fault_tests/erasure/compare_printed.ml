(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* [compare_printed ACTUAL EXPECTED]: the two printed sources must be identical. *)
let read path = In_channel.with_open_bin path In_channel.input_all

let () =
  let actual = read Sys.argv.(1) and expected = read Sys.argv.(2) in
  if actual <> expected then (
    prerr_endline
      ("erasure: " ^ Sys.argv.(1) ^ " differs from " ^ Sys.argv.(2)
     ^ ": an erased hook is not a plain definition");
    exit 1)
