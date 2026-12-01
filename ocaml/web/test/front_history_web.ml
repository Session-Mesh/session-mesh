(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with GET /api/history, its
   search, and GET and DELETE /api/history/{agent}/{sid} answered on a History
   owner (History_routes), for tests/web-front-history-differential.test.ts.
   mesh-web itself keeps them forwarded while server.py owns the index its
   listing reads. *)

(* The test server lists no session: no conversation is live, as for server.py
   on a PTY host that lists none. *)
let () =
  Front_main.run ~native_history:(fun _ _ -> None) ~native_events:false ()
