(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the state hub running the
   native listing producer, GET /api/sessions and POST /api/event answered on
   it (Front_listing_wiring), for tests/web-front-listing-differential.test.ts.
   It runs with no server.py behind it: the producer writes the files
   server.py's own round writes. *)

let () = Front_main.run ~native_listing:true ~native_events:false ()
