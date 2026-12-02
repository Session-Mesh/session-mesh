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

val writes :
  Front_state.t -> g2:G2_routes.backends -> g3:G3_routes.t -> Route_handler.native list
(** The routes that write to the hub's signal registry and open queue, which
    the listing on the same hub serves to the pages: [PUT /api/board/@self],
    [PUT /api/board/{name}], the two board [revision/restore] routes,
    [POST /api/demo-scene/@self/open-named] ({!G2_routes.write_routes}),
    [POST /api/open] and [POST /api/stat] ({!G3_routes.opens_routes}). Bound
    by [mesh-web] only when the hub runs the listing ([native_listing]):
    while [server.py] answers [GET /api/sessions] it owns the queue and the
    registry, and these routes stay forwarded to it. *)
