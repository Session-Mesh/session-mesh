(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner's configuration routes answered on the configuration owner
    ({!Front_config}) ([Owner_browser] routes: the handlers take the
    [Auth.browser_owner] proof, which is [_require_owner_cookie]):

    - [GET /api/config] ([api_config]): no query (400), then the report
      ({!Config_report}, with {!Config_host}'s answer), the aliases
      ([declared_accounts], [accounts_projection]), the provisioning backends
      and the elevation, [Cache-Control: no-store];
    - [POST /api/config/elevate] ([api_config_elevate]): the bounded JSON object
      (4096 bytes), then the window's checks and grant on the owner, with a
      [mesh_elev] cookie of [secrets.token_urlsafe(32)];
    - [POST /api/config/elevate/revoke];
    - [POST /api/config/launch] ([api_config_launch], and its
      [{"settings": ...}] form, [_write_runner_settings]);
    - [POST /api/config/launch-options];
    - [GET /api/dirs] ([project_dirs], [Owner]): the home and the roots, then
      the visible sub-folders of each root, newest first, each one a session may
      start in ([_startable_dir]);
    - [POST /api/dirs/recent] ([api_dirs_recent]): a browser's recent folders
      moved into the runner settings under the write lock (503
      [settings-unreadable] when the file cannot be read whole).

    The checks and their order are {!G5_config_route}'s; the files are written
    by {!Launch_settings} in a system thread under
    {!Front_config.with_write_lock}, and the new values applied on the owner
    before the lock is released.

    {b The aliases' login files.} Before a folder is judged or shown
    ([GET /api/dirs], [POST /api/dirs/recent], [POST /api/config/launch],
    [GET /api/config]), the account protection is refreshed and awaited
    ({!View_accounts.refresh}: the program runs only when the alias files
    changed), so the deny list holds every alias's login files. [server.py]
    relies there on its background refresh (at start, and at each listing
    round); the front also has one ({!Front_config.protection}).

    {b Not bound by [mesh-web].} While [server.py] runs behind the front, it
    keeps its own launch settings, agent options and elevation window, and every
    launch reads its copy: a write answered here would not reach it. The routes
    are bound by the test server [web/test/front_config_web.exe] only (native
    probe [MESH_FRONT_CONFIG_WEB]), until they move with every launch route.

    {b Differences.} The [mesh_elev] cookie is read only when unambiguous (one
    [Cookie] header of visible ASCII without quote or backslash, one [mesh_elev]
    pair): aiohttp's lenient parser may find a value where this finds none, so
    an elevation is only ever refused more often. An integer beyond 63 bits or a
    non-finite number in [enabled_agents], [workspace_roots] or [settings] is
    400 ["invalid"] here (Python gives its own message). [GET /api/config] reads
    the aliases before its report, where [server.py] reads them after it: the
    recent folders shown are never older than the aliases. *)

type report = {
  facts : Config_report.t;
  host : unit -> Yojson.Safe.t;
      (** [await _config_host()]: {!Config_host.report}. *)
  provisioning : unit -> G5_accounts_route.capabilities;
      (** [_provision_capabilities()] on the owner's helper slots and counter
          ({!G5_accounts_front.provision_capabilities}). *)
}
(** What [GET /api/config] reads beside the owner. *)

type t

val create :
  hub:Front_config.t ->
  accounts:View_accounts.t ->
  ?report:report ->
  owner_auth:Legacy_owner.t ->
  secret:string ->
  getenv:(string -> string option) ->
  home:string ->
  conf_dir:string ->
  deny:(unit -> string list) ->
  proxy_trust:Origin.proxy_trust ->
  random_bytes:(int -> string) ->
  unit ->
  t
(** [owner_auth]: the current cookie value, whose hash binds an elevation
    ([_owner_binding]). [secret]: the master token. [deny]: [view.VIEW_DENY]
    now. [accounts]: the account protection, refreshed (awaited, one at a time
    with the others) before [GET /api/dirs], [POST /api/dirs/recent],
    [POST /api/config/launch] and [GET /api/config] judge or show a folder.
    [report]: [GET /api/config] is bound when given. *)

val clear_elevations : t -> unit
(** [api_logout_all]'s [ELEVATIONS.clear()] and [ELEVATION_FAILURES.clear()]. *)

val routes : t -> Route_handler.native list
(** [GET /api/config] when {!create} had a [report]; the four writes; then
    [GET /api/dirs] and [POST /api/dirs/recent]. *)

val hub_of_environment :
  conf_dir:string ->
  getenv:(string -> string option) ->
  (Front_config.t, string) result
(** The owner, not started, with what [server.py] loads at start: the launch
    settings ([MESH_LAUNCH_SETTINGS]; an invalid file is [Error], as it stops
    [server.py]) and the agent options (an invalid file is kept as the error
    that refuses every launch). *)

val of_environment :
  hub:Front_config.t ->
  accounts:View_accounts.t ->
  ?report:report ->
  conf_dir:string ->
  getenv:(string -> string option) ->
  proxy_trust:Origin.proxy_trust ->
  deny:(unit -> string list) ->
  unit ->
  (t, string) result
(** The routes on a started [hub], with the token and the cookie generation of
    [conf_dir]. *)

val record_recent_folder : t -> string -> unit
(** [_record_folder(cwd)] under the launch write lock, for [POST /api/new]
    from the owner's browser: the folder, resolved, first in the runner's
    recent folders when [GET /api/dirs] could list it. A failure is logged and
    never raised (the session has started). The caller checks the browser
    (owner cookie, no [Authorization] header). *)
