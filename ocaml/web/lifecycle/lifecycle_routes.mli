(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The lifecycle routes answered by the front on {!Front_lifecycle}.

    [mesh-web] does not bind them: [server.py], behind it, keeps writing the
    same files ([mesh.json], the recovery snapshot, the identity registry)
    under its own in-process locks, so the group moves when [server.py] stops
    serving it. The test server [front_lifecycle_web.exe] binds them, and
    [tests/web-front-lifecycle-differential.test.ts] compares it with
    [server.py] byte for byte.

    {b pre} the proof of the route's class ([Auth.owner Auth.request]): a
    handler is reachable only through {!Route_handler.binding}.
    {b post} aiohttp's answer: the JSON reply ([web.json_response]), the
    HTTP error's status and text ([text/plain; charset=utf-8]), or aiohttp's
    500 for any other failure. *)

val respond : request:Http.Request.t -> G7b_body.reply G7b_error.r -> Ws_http.response_action
(** The answer aiohttp writes for a lifecycle handler's outcome. *)

val routes : Front_lifecycle.t -> Route_handler.native list
(** [POST /api/organize] (owner), [GET /api/restore/rebind] (the owner's
    browser). *)

val extra_native : Front_main.extra_native
(** {!routes} on a {!Front_lifecycle.t} built from the server's
    configuration: the PTY host's socket and [MESH_CONF_DIR]. *)
