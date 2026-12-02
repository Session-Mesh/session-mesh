(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server with no Python worker. The installed front still forwards the
   routes until cutover. *)
let () = Front_main.run ~native_events:false ~native_dictation:true ()
