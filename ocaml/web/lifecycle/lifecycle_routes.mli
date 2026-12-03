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
    [server.py] byte for byte. The kill and the discard ({!listing_routes})
    need the state hub and the native listing producer: only the test server
    with every native group ([front_all_web.exe]) binds them, compared with
    [server.py] by [tests/web-front-lifecycle-ends.test.ts].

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

val listing_routes : Front_lifecycle.t -> Lifecycle_ends.listing -> Route_handler.native list
(** [POST /api/kill/{name}] and [POST /api/restore/discard] (owner): they
    need the state hub and the listing producer's describer
    ({!Lifecycle_ends}). *)

val on_listing : Front_main.on_listing
(** {!listing_routes} on a {!Front_lifecycle.t} built from the server's
    configuration, for [Front_main.run ~native_on_listing] (with
    [native_listing] only). *)

val on_listing_launch : Front_main.on_listing
(** {!on_listing} and [POST /api/new] (owner) on the launch owner
    ({!Launch_owner}): the server's PTY host, the producer's identity registry,
    the configuration owner's launch settings, options and recent folders, the
    alias cache and the profile helper's queue of [owners]. Opt-in: only the
    test server with every group binds it; it refuses to start without
    [native_config] or when the installation's launch catalogue cannot be
    built. *)

val on_listing_restore : Front_main.on_listing
(** {!on_listing_launch} and [POST /api/restore] (owner) on the restore owner
    (the discard too, on the same effects, and [POST /api/restore/rebind],
    the owner's browser)
    ({!Restore_owner}), with the same launch owner, the producer's [sessions()]
    and identity registry, and the process's mailbox. Opt-in: only the test
    server with every group binds it. *)

val restore_routes :
  ?holds:Conversation_holds.t ->
  Front_main.owners ->
  lifecycle:Front_lifecycle.t ->
  launch:Launch_owner.t ->
  Route_handler.native list
(** {!on_listing_restore}'s routes on a lifecycle and a launch owner the
    caller built: the production composition ({!Front_composition}), which
    gives the same launch owner to the adopt owner, the session actions
    ({!Session_action_routes.with_launch}) and the History resume, and the
    same [holds] (the recently started and resuming conversations) to the
    History resume ({!History_owner}). *)

(** {1 For the restore owner} *)

val with_body : Route_handler.context -> (string -> G7b_body.reply G7b_error.r) -> Ws_http.response_action
(** The body as aiohttp reads it (at most {!G7b_body.body_max} + 1 bytes), then {!respond}. *)

val lifecycle_of : env:Eio_unix.Stdenv.base -> config:Front_env.t -> Front_lifecycle.t

val launch_owner : Front_main.owners -> env:Eio_unix.Stdenv.base -> config:Front_env.t -> Front_lifecycle.t -> Launch_owner.t
(** The launch owner {!on_listing_launch} builds: exits the server (status 2) when it cannot be built. *)

val launch_routes : Launch_owner.t -> Route_handler.native list
(** [POST /api/new] (owner) on this launch owner. *)

