(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [POST /api/adopt] (owner) on the adopt owner ({!Adopt_owner}), beside the
    routes of {!Lifecycle_routes.restore_routes} and on their launch owner.

    Opt-in: only the composition {!Front_composition} binds it (the test
    servers, and [mesh-web] only when its caller opts in; by default
    [mesh-web] forwards [POST /api/adopt] to [server.py], whose idle watcher
    holds [pending.json] while it runs). Binding it starts the front's idle watcher,
    whose [pending] and [moved] the listing shows ({!Front_main.owners}
    [idle]). Compared with [server.py] by [tests/web-front-adopt.test.ts]. *)

val owner_routes : sw:Eio.Switch.t -> Adopt_owner.t -> Route_handler.native list
(** [POST /api/adopt] on an adopt owner the caller created ([pending.json]
    already loaded by {!Adopt_owner.create}); starts its idle watcher under
    [sw]. *)
