(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Group G5's account routes answered by the front: the twelve
    [/api/accounts/*] routes of [api_accounts] ([Owner_browser]), on
    {!G5_accounts_route}. Each handler takes the [Auth.browser_owner] proof: the
    owner's browser cookie and no [Authorization] header, as
    [_require_owner_cookie] requires; the rest of [api_accounts] (origin,
    [Sec-Fetch-Site], query, content type, body, the busy counter, the helper's
    envelope) runs in [api_accounts]'s order.

    Kept forwarded by [mesh-web], with the reason: the five [/api/config]
    routes. The elevation window ([ELEVATIONS], read by all five),
    [LAUNCH_SETTINGS] and [AGENT_OPTIONS] (which [/api/config/launch] and
    [launch-options] replace and every session launch reads) are [server.py]'s
    in-memory state while it runs behind the front; their owner here is
    {!Front_config} ({!Config_routes}, bound by a test server).

    {b Differences.} The busy counter (12 runs waiting or running) and the four
    helper slots are the configuration owner's ({!Front_config.helper_slots},
    {!Front_config.helper_pending}), shared with [GET /api/config]'s
    provisioning answer when the front answers it. While [server.py] also runs
    the helper for its own [/api/config] and the managed launches, up to twice
    as many helpers may run as with [server.py] alone. *)

type t

val create :
  hub:Front_config.t ->
  mgr:_ Eio_unix.Process.mgr ->
  clock:_ Eio.Time.clock ->
  helper:(unit -> string option) ->
  conf_dir:string ->
  list_sessions:(unit -> Yojson.Safe.t option) ->
  proxy_trust:Origin.proxy_trust ->
  t
(** [helper]: [mesh-profile] found as [fsutil.helper_command] finds it, at each
    run ([work_command]). [list_sessions]: the PTY host's [list], [None] when it
    refused or could not be reached ([HTTPException] or [ValueError]); it raises
    for a refusal whose text is not a string (aiohttp's 500). *)

val qualify :
  conf_dir:string -> Yojson.Safe.t -> Yojson.Safe.t list -> Yojson.Safe.t list
(** [_qualify_profiles(profiles, sessions)] on Linux: each profile with
    [switch_qualified], true when it is enabled, not managed, and its backend is
    one a listed session could switch natively ([_native_switch_available]). A
    listing that is not a valid PTY host list counts as no session. *)

val provision_capabilities : t -> G5_accounts_route.capabilities
(** [_provision_capabilities()] on the shared slots and counter. *)

val routes : t -> Route_handler.native list
(** The twelve routes, in registry order. *)

val managed_launch_context :
  t -> Yojson.Safe.t -> (G5_accounts_route.managed_context, [ `Refused ]) result
(** [_managed_launch_context(ref)] on this owner's helper slots and queue: for
    [POST /api/new] with a managed Codex profile. *)

val operator_profiles : t -> Yojson.Safe.t option
(** [_profile_envelope("profiles.list", *_profile_run("operator-switch",
    "profiles.list", b"{}"))] for [POST /api/session-actions/operator/switch]:
    the helper's validated [profiles.list] envelope (an [ok] one or a coded
    refusal), [None] when it gave no valid answer. On this owner's helper
    slots; like [_profile_run], it does not take part in the busy counter. *)
