(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The state hub with the native listing producer ({!Listing_producer}), and
    its routes: [GET /api/sessions] and [POST /api/event] (
    {!State_routes.routes}), and [GET /api/portfolio/diff/{selector}]
    ({!Portfolio_diff_route}) on the store the producer mints its selectors
    with.

    {b Not bound by [mesh-web].} The producer writes the recovery snapshot, the
    identity registry, the organisation, the witnessed-stop ledger and the
    conversation names, which [server.py]'s own round writes while it runs
    behind the front: only the test server of [web/test] starts it, with no
    [server.py] behind it. The open queue, the wake lines, the session requests
    and the mail consent are other owners': the producer gets empty values for
    them ({!Listing_producer.empty_providers}), but for the open queue (the
    hub's) and the pending session requests, which the owner of the request
    store provides once it is built (the last value of {!start}); the idle
    watcher's [pending] and [moved] are read from [idle]. *)

val start :
  idle:Listing_idle.t ->
  wake_trigger:(unit -> unit) ->
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  static_dir:string ->
  install_dir:string ->
  getenv:(string -> string option) ->
  Front_state.t
  * Route_handler.native list
  * (prune:bool -> Yojson.Safe.t list -> Yojson.Safe.t list)
  * Listing_files.t
  * (unit -> Front_state.listing)
  * ((unit -> Yojson.Safe.t option) -> unit)
(** [idle]: what the idle watcher's owner publishes ([moved], [pending]).
    Create the hub with the front's effects (the host's list read by
    {!Listing_host}, with its identity), start it with the producer, and return
    it with its routes and the producer's [_describe_with_hooks]
    ({!Listing_producer.describe_with_hooks}), and the producer's files
    (its identity registry, for the launch claims), and [sessions()]: one more
    round of the same producer on a fresh host read (it may raise), and the
    setter of the producer's [sessionRequests] read ([_read_extras]'s
    [session_requests.pending()] as the page shows it; [None] keeps the last
    value): until it is called, the producer reads [[]], as before.
    [wake_trigger] is [agent_wakes.trigger()] ({!Mail_wake.trigger} when the front owns the wakes, a
    no-op otherwise). *)
