(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The read-only configuration report ([api_config], [config_report],
    [launch_projection], [runner_settings_projection], [_config_host]): the
    report assembled from facts the caller read (paths, versions, the PTY host's
    answer, the launch settings), in Python's key order. Nothing here reads the
    file system, the environment or a process. *)

type tree = Yojson.Safe.t

(** {1 PTY host} *)

type host_kind = Native | Python | Other

val host_kind : string -> host_kind
(** [_host_kind(exe)]: [mesh-ptyhost*] and [mesh_ptyhost*] are native, [python*]
    is Python. *)

val host_kind_name : host_kind -> string

(** What listing the host's sessions gave ([_config_host]). *)
type host_answer =
  | Not_reached  (** [HostNotReached]: nothing accepts connections. *)
  | Bad_reply  (** [HostBadReply], or bytes that are not JSON. *)
  | Failed  (** An [HTTPException]: accepted, then failed or refused. *)
  | Listed of tree  (** The decoded answer, which may not be a list. *)

val host_report :
  identity:string option -> executable:string option -> host_answer -> tree
(** [_config_host]'s result: [running], [reply_valid], [kind], [executable],
    [version] and at most 32 capabilities (strings of at most 64 characters,
    sorted). *)

(** {1 Launch} *)

type launch = {
  configured : bool;
  workspace_roots : string list;
  enabled_agents : string list;
  known_agents : string list;
  revision : string option;  (** [None]: not editable. *)
  max_roots : int;
  max_path : int;
  defaults : tree;
  agent_options : (string * string list) list;  (** Preset and tokens. *)
  options_revision : string;
  options_error : string option;
}

val launch_projection : launch -> tree
(** [launch_projection]: options are joined with [shlex.join], presets and
    agents sorted, [editable] is "has a revision". *)

val runner_max_length : (string * int) list
(** [launchsettings.RUNNER_MAX_LENGTH]: [operator_name], 40 characters. *)

val runner_max_entries : (string * int) list
(** [launchsettings.RUNNER_MAX_ENTRIES]: [recent_folders], 8 entries. *)

val runner_settings_projection :
  values:tree ->
  usable_recent_folders:(tree -> string list) ->
  max_length:(string * int) list ->
  max_entries:(string * int) list ->
  tree
(** [runner_settings_projection]: [recent_folders] replaced by the usable ones
    without repeats; [max_length] and [max_entries] are written as the maps of
    each key to its bound ([RUNNER_MAX_LENGTH], [RUNNER_MAX_ENTRIES]), in the
    given order. *)

(** {1 The report} *)

val elevation : seconds_left:int -> tree
(** [{"active", "seconds_left", "duration"}]. *)

val accounts_available :
  file:[ `Absent | `Refused | `Ok ] -> native:bool -> bool

val finish :
  report:tree ->
  accounts:tree ->
  accounts_available:bool ->
  provisioning:G5_accounts_route.capabilities ->
  elevation_left:int ->
  tree
(** What [api_config] adds to [config_report]: [accounts], [accounts_available],
    the provisioning backends under [capabilities.profile_provision] and the
    managed offers when there is a backend, and [elevation]. *)
