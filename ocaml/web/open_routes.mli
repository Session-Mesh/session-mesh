(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The agent routes that queue a transient command for the pages, on the hub's
    open queue ({!Open_queue} through {!Front_state.Open_record}):
    [POST /api/board/@self/open] ([api_board_open]),
    [POST /api/board/@self/refresh] ([api_board_refresh]) and
    [POST /api/demo-scene/@self/open] ([api_demo_scene_self_open]). Each
    refuses any byte of body ([_require_empty_body]) and binds the command to
    the token's incarnation, never to the body.

    Bound by [web/test/front_wake_web.exe] only: pages read the queue from
    [GET /api/sessions], which stays [server.py]'s until the listing producer
    runs on the hub. *)

val routes : Front_state.t -> Route_handler.native list
