(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Print the conformance examples. To refresh the committed copies:
     dune exec ./local_extension/test/lx_vectors_gen.exe > ../docs/local-extension/vectors-v1.jsonl
   then copy that file over local_extension/test/vectors-v1.jsonl. *)

let () = print_string (Lx_vectors.rendered ())
