(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [POST /api/adopt] (owner) on the adopt owner ({!Adopt_owner}), beside the
    routes of {!Lifecycle_routes.on_listing_restore} and on their launch owner.

    Opt-in: only the test server with every group binds it ([mesh-web] still
    forwards [POST /api/adopt] to [server.py], whose idle watcher holds
    [pending.json] while it runs). Binding it starts the front's idle watcher,
    whose [pending] and [moved] the listing shows ({!Front_main.owners}
    [idle]). Compared with [server.py] by [tests/web-front-adopt.test.ts]. *)

val on_listing : Front_main.on_listing
