(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Strict, opt-in launch settings ([launchsettings.py]): the workspace roots
    and the integrated agent presets Mesh may launch, the per-preset launch
    options the owner stores, and the runner's recent folders.

    Every result, message and written byte is the one [launchsettings.py] gives
    for the same input (tests/launch-settings-parity.test.ts compares them),
    except where noted:

    - JSON is decoded once by {!Launch_json.decode}, which refuses duplicated
      keys, escaped lone surrogates, integers beyond 63 bits, numbers that
      overflow a float and nesting deeper than 512: Python's [json.loads]
      accepts them. Such a file is refused here with the message Python gives
      for a file that is not JSON ([... is not JSON], [...: not valid JSON]).
      This only refuses more.
    - A resolved root whose path is not valid UTF-8 (a symbolic link to a file
      name that is not UTF-8) is refused as [workspace root is unavailable];
      Python accepts it (surrogate-escaped). Refuses more.
    - A path holding a NUL byte: Python raises [ValueError] from a few places
      ([allows_cwd], reading [MESH_LAUNCH_SETTINGS]); here it is a refusal
      ([false], [... is unavailable]).
    - Errors of the file system that Python lets through as [OSError] (a home
      directory that does not resolve, a failed write) are {!Os_error}: their
      text is the system's, not Python's.
    - Unicode categories are Python 3.14's (Unicode 16.0): Uucp has 17.0, and a
      code point it dates after 16.0 counts as unassigned ([Cn]), as Python sees
      it. A code point whose category itself changed in 17.0 may differ.

    {b Not ported}: the operator name ([_runner_text], [read_runner_settings],
    [write_runner_settings]). It needs Unicode NFC normalisation, which no
    dependency of this project provides (uunf is not one), and Python's 16.0
    tables. The web server keeps the Python functions until that is ported.

    The caller serialises the writes, as in Python. Nothing here reads the
    process environment or the home directory by itself: both are passed. *)

(** {1 Errors} *)

type root_error =
  | Root_invalid  (** Not a string, empty, or over 1024 code points. *)
  | Root_not_absolute
  | Root_unavailable  (** Does not resolve (missing, loop, NUL, not UTF-8). *)
  | Root_outside_home  (** Not a directory, or not inside the home. *)

type invalid =
  | Not_exactly_v1
  | Roots_and_agents_required
  | Root of root_error
  | Roots_not_unique
  | Agents_not_unique
  | Agent_not_integrated
  | Env_invalid  (** [MESH_LAUNCH_SETTINGS] is empty. *)
  | Env_not_physical  (** Relative, or a symbolic link. *)
  | Env_unavailable
  | Env_too_large
  | Env_not_json
  | Folder_count  (** [validate_update]: not 1 to 16 roots. *)
  | No_agent_enabled
  | Unknown_agent of string  (** [str(agent)[:40]]. *)
  | Root_refused of string * root_error  (** [root[:80]] or [?], and why. *)
  | Root_protected of string  (** [root[:80]]. *)
  | Settings_too_large
  | Runner_too_large of string  (** The file's name. *)
  | Runner_not_json of string
  | Runner_not_object of string
  | Runner_would_exceed
  | Folders_expected
  | Options_not_v1
  | Options_not_a_map
  | Options_unknown_preset of string  (** The key, as given. *)
  | Options_invalid_tokens of string
  | Options_unavailable
  | Options_too_large
  | Options_not_json
  | Options_would_be_too_large

type conflict = Not_configured | Stale_revision | Stale_options | File_changed

type error =
  | Invalid of invalid  (** [InvalidLaunchSettings]. *)
  | Other_runner_version of string
      (** [OtherRunnerVersion] (an [InvalidLaunchSettings]): the file name. *)
  | Conflict of conflict  (** [ConflictError]. *)
  | Os_error of string  (** An [OSError] Python does not catch. *)

val message : error -> string
(** [str(exc)] of the Python exception, byte for byte (but {!Os_error}). *)

val conflict_code : conflict -> string
(** [ConflictError.code]: [not-configured], [stale-revision] (both stale kinds:
    the launch settings and the agent options say it in their own words),
    [file-changed]. *)

(** {1 Paths as Python sees them} *)

val pathlib : string -> string
(** [str(Path(s))]: no empty or [.] component, no trailing slash, [//] kept only
    as exactly two leading slashes. *)

val normpath : string -> string
(** [os.path.normpath]. *)

val abspath : string -> string
(** [os.path.abspath]. *)

val realpath : strict:bool -> string -> (string, string) result
(** [os.path.realpath] of Python 3.14, with its [strict] rules (a missing
    component, a loop, a non-directory before the last component). The error is
    the system's message. *)

val python_repr : string -> string
(** [repr(str)] of a UTF-8 string, with Python's printable test. *)

val python_str : Launch_json.t -> string
(** [str(value)] of what [json.loads] builds. *)

(** {1 Launch settings} *)

type root
(** A workspace root: the physical, existing directory a configured path
    resolved to, inside the home, at the time it was checked. *)

val root_path : root -> string

type revision
(** The SHA-256 of a settings file's exact bytes. *)

val revision_of : string -> revision
val revision_hex : revision -> string

type t
(** Settings loaded once: either legacy (no file: every agent, every directory)
    or a validated v1 file. *)

val configured : t -> bool
val roots : t -> root list

val enabled_agents : t -> Launch_agent.Preset.t list
(** Sorted by name. *)

val source : t -> string option
(** The file the values were read from. *)

val unconfigured : t
(** [LaunchSettings((), KNOWN_AGENTS, False)]. *)

val parse : home:string -> Launch_json.t -> (t, error) result
(** {pre}[home] names an existing directory (it is resolved here).
    {post}[Ok] only for exactly [{"v": 1, "workspace_roots": [1..16 unique
    roots], "enabled_agents": [non-empty, unique, known presets]}]; [v] is
    compared as Python's [==] (so [1.0] and [true] are [1]).
    {violators} An unknown field, a relative or escaping root, a duplicate. *)

val defaults : home:string -> (Launch_json.t, error) result
(** [{"enabled_agents": sorted presets, "workspace_roots": [resolved home]}]. *)

val env_name : string
(** [MESH_LAUNCH_SETTINGS]. *)

val load_with_revision :
  env:(string -> string option) ->
  home:string ->
  (t * revision option, error) result
(** [None] revision and {!unconfigured} when the variable is unset. *)

val load_from_env :
  env:(string -> string option) -> home:string -> (t, error) result

val allows_cwd : t -> string -> bool
(** Unconfigured: true. Else the directory must resolve and lie inside a root; a
    path that does not resolve is refused. *)

val doctor : t -> string
(** The line [python3 launchsettings.py] prints (without its newline). *)

(** {1 Protected places} *)

type places
(** Each protected entry as typed ([abspath]) and resolved (non-strict). *)

val deny_places : string list -> places

val protected : string -> string -> places -> bool
(** [protected root resolved places]: the folder as typed or resolved is one of
    the places or inside one. *)

(** {1 Owner edits} *)

val validate_update :
  home:string ->
  deny:string list ->
  agents:Launch_json.t ->
  roots:Launch_json.t ->
  (t, error) result

val write_update :
  env:(string -> string option) ->
  home:string ->
  deny:string list ->
  agents:Launch_json.t ->
  roots:Launch_json.t ->
  expected:string ->
  applied:revision option ->
  (t * revision, error) result
(** {pre}The caller serialises calls.
    {post}On [Ok], the file was replaced atomically (its mode kept) by
    [json.dumps(..., indent=2) + "\n"], and the revision is that of the new
    bytes. Nothing is written on [Error]. *)

(** {1 Runner settings: the recent folders} *)

val runner_settings_file : string

val plain_folder : string -> bool
(** An absolute, [normpath]-shaped path of at most 1024 bytes once written as
    JSON, with no control, format, surrogate, private-use, unassigned or
    separator character; text that is not UTF-8 is not one. *)

val add_recent_folders :
  string -> string list -> newest:bool -> (string list, error) result
(** Never repairs: a file that cannot be read whole, or of another version, is
    an error and is left as it is. *)

(** {1 Agent launch options} *)

val agent_options_file : string

type options = (Launch_agent.Preset.t * string list) list
(** In the file's order; each list holds 1 to 32 tokens of 1 to 512 code points,
    without newline, carriage return or NUL. *)

val parse_agent_options : Launch_json.t -> (options, error) result
val load_agent_options : string -> (options * revision option, error) result

val write_agent_options :
  string ->
  changes:options ->
  expected:string option ->
  (options * revision, error) result
(** An empty token list removes the preset. [expected] must be the current
    revision ([None]: no file yet). *)
