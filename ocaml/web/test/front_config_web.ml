(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-web with the configuration writes answered on the configuration owner
   (Config_routes), a test server for the configuration routes alone. *)

let () = Front_main.run ~native_events:false ~native_config:true ()
