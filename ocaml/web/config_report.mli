(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [config_report(origin, host_report)]: the closed, secret-free projection of
    [GET /api/config], from what [server.py] reads at start (its paths, the
    listening address, the board bridge's path) and what it reads at each
    request (the files present, the programs on [PATH], the client version, the
    release folder, the push subscriptions). Keys in Python's order. *)

type t

val create :
  getenv:(string -> string option) ->
  install_dir:string ->
  conf_dir:string ->
  pty_socket:string ->
  cache_dir:string ->
  port:int ->
  trust_proxy:bool ->
  client_version:Client_version.t ->
  (t, string) result
(** [install_dir]: [ROOT], [server.py]'s folder resolved (the static folder's
    parent). [getenv]: the environment [server.py] imports [agentmcp] with
    ([MESH_BIN_DIR], [MESH_OPAM_SWITCH], [PATH], [MESH_HOST]). The board
    bridge's path is worked out now, as [agentmcp.BOARD_MCP] at import.
    {b violators} a relative [MESH_BIN_DIR], or an opam switch that cannot be
    resolved: [Error], as the import fails. *)

val release_identity : install_dir:string -> Yojson.Safe.t
(** [release_identity()]: [{"release", "revision"}] from
    [<install_dir>/../bundle.json], or ["development"] for a source checkout
    ([<install_dir>/.git] exists). *)

val claude_config_layout : getenv:(string -> string option) -> Yojson.Safe.t
(** Metadata-only advice for distinct conventional Claude global config files,
    or a conventional layout with only the legacy file. Never reads
    file contents; other profile roots and uncertain metadata return [null]. *)

val report :
  t ->
  origin:Request_view.scheme * string ->
  host:Yojson.Safe.t ->
  launch_settings:Launch_settings.t ->
  launch:Yojson.Safe.t ->
  runner_settings:Yojson.Safe.t ->
  Yojson.Safe.t
(** [config_report]: [paths], [version], [capabilities], [host] (given),
    [agents], [launch] (given: [launch_projection()]), [runner_settings]
    (given: [runner_settings_projection()]), [network], [notifications].
    {b violates} raises [Unix.Unix_error] or [Sys_error] when a client file
    cannot be read ({!Client_version.current}): aiohttp's 500. *)
