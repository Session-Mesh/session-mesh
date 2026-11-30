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

    Kept forwarded, with the reason: the five [/api/config] routes. The
    elevation window ([ELEVATIONS], read by all five), [LAUNCH_SETTINGS] and
    [AGENT_OPTIONS] (which [/api/config/launch] and [launch-options] replace and
    every session launch reads) and the accounts cache are [server.py]'s
    in-memory state.

    {b Differences.} The busy counter (12 runs waiting or running) and the four
    helper slots are this process's: while [server.py] also runs the helper for
    [/api/config] and the managed launches, up to twice as many helpers may run
    as with [server.py] alone. *)

type t

val create :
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

val routes : t -> Route_handler.native list
(** The twelve routes, in registry order. *)
