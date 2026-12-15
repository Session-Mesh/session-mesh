(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Strict, opt-in launch settings ([launchsettings.py]): the workspace roots
    and the integrated agent presets Mesh may launch, the per-preset launch
    options the owner stores, and the runner's recent folders.

    {b Python version.} The port follows Python 3.12, the interpreter Mesh is
    released and tested with: its [os.path.realpath] and [Path.resolve], and its
    Unicode tables (15.0.0). Every result, message and written byte is the one
    [launchsettings.py] gives under Python 3.12 for the same input
    (tests/launch-settings-parity.test.ts compares them), except where noted:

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
      ([allows_cwd], reading [MESH_LAUNCH_SETTINGS], a protected place); here it
      is a refusal ([false], [... is unavailable], {!Os_error}).
    - Errors of the file system that Python lets through as [OSError] (a home
      directory that does not resolve, a failed write) are {!Os_error}: their
      text is the system's, not Python's.
    - Unicode categories are Python 3.12's (Unicode 15.0.0): Uucp has 17.0, and
      a code point it dates after 15.0 (15.1 included) counts as unassigned
      ([Cn]), as Python 3.12 sees it; U+1171E keeps its 15.0 category ([Mn]).
    - A path that Python 3.13 and later resolve more strictly is refused or
      protected as they do (see {b Other Python versions} below). Refuses more.

    {b Python 3.12 exceptions the module does not catch.} Python 3.12's
    [Path.resolve] raises [RuntimeError("Symlink loop from ...")] for a symbolic
    link loop, strict or not, and [launchsettings.py] catches only [OSError] and
    [ValueError]. Each such case is an error here, {!Symlink_loop} with the same
    message, never an acceptance:
    - the home directory loops ([parse], [defaults], [load_with_revision],
      [validate_update], [write_update]);
    - a workspace root loops: the error is not a {!root_error} and carries no
      [root[:80]] prefix ([parse], [load_with_revision], [validate_update],
      [write_update]);
    - a directory given to {!allows_cwd} loops (a configured [t]);
    - a protected place of [deny] loops, once a root has resolved
      ({!deny_places}, [validate_update], [write_update]).

    Python 3.12's [realpath] also recurses once per nested symbolic link, and a
    chain of about 1000 raises [RecursionError] (a [RuntimeError]) at a depth
    that depends on the caller's stack: from 900 nested links, every place above
    refuses with {!Symlinks_too_deep}.

    {b Other Python versions.} Python 3.13 and later resolve some paths
    differently. Where an outcome depends on the version, this port gives the
    stricter outcome of Python 3.12 and Python 3.13+, never one that only one of
    them would refuse to give:
    - a loop is an [OSError] there (a refused root, a [false] from [allows_cwd],
      a protected place resolved without error); this port refuses with
      {!Symlink_loop}, as Python 3.12;
    - strict resolution (a root, the home, {!allows_cwd}): a component that is
      not a directory followed by any part, even [..] or the trailing [/] of a
      symbolic link's target ([home/file.txt/..], a link to [file.txt/]),
      resolves lexically for Python 3.12 and is [NotADirectoryError] for 3.13+.
      It is refused here as 3.13+ does: [workspace root is unavailable], a
      [false] from [allows_cwd], an {!Os_error} for the home. Python 3.12
      accepts such a root;
    - a protected place with a loop, then [..] ([home/loop/../alias]): Python
      3.12 keeps what follows the loop unresolved ([home/alias]), 3.13+ resolves
      it ([home/a], where [alias] points). Both are protected here
      ({!deny_places}), so a folder either version protects is protected;
    - code points assigned in Unicode 15.1 and 16.0 are hidden here
      ([plain_folder] refuses them, [python_repr] escapes them), as Python 3.12
      sees them.

    The operator name ([_runner_text]) is normalised with uunf (NFC), whose
    Unicode version may be later than 15.0: a character assigned since is
    hidden either way, so it is refused on both sides; a composition that a
    later version adds between two characters of 15.0 or earlier is not
    clamped (none is known).

    The caller serialises the writes, as in Python. Nothing here reads the
    process environment or the home directory by itself: both are passed. *)

(** {1 Errors} *)

type root_error =
  | Root_invalid  (** Not a string, empty, or over 1024 code points. *)
  | Root_not_absolute
  | Root_unavailable
      (** Does not resolve (missing, loop, NUL, not UTF-8, a non-directory
          followed by more parts). *)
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
  | Runner_text of string
  | Unknown_runner_setting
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
  | Symlink_loop of string
      (** The [RuntimeError] of Python 3.12's [Path.resolve] on a symbolic link
          loop: the path it names. *)
  | Symlinks_too_deep
      (** The [RecursionError] of Python 3.12's [realpath]: 900 symbolic links
          or more, each naming the next. *)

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
(** [os.path.realpath] of Python 3.12: strict, a component that cannot be
    [lstat]ed or a loop is an error (the system's message); not strict, the path
    after a loop is kept unresolved. A file followed by [..] is not an error
    (Python 3.13 and later check that a component before the last is a
    directory). This is Python 3.12's function alone: the roots, the home,
    {!allows_cwd} and {!deny_places} also apply Python 3.13+'s rules (see
    {b Other Python versions} above). *)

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

val allows_cwd : t -> string -> (bool, error) result
(** Unconfigured: [Ok true]. Else the directory must resolve and lie inside a
    root; a path that does not resolve, under Python 3.12 or 3.13+, is
    [Ok false], a symbolic link loop is {!Symlink_loop}. *)

val doctor : t -> string
(** The line [python3 launchsettings.py] prints (without its newline). *)

(** {1 Protected places} *)

type places
(** Each protected entry as typed ([abspath]) and resolved (non-strict), as
    Python 3.12 and, when it differs, as Python 3.13+ resolves it. *)

val deny_places : string list -> (places, error) result
(** {!Symlink_loop} when an entry loops (the non-strict [Path.resolve] of Python
    3.12 raises it too). An entry both versions resolve, but differently
    ([home/loop/../alias]), protects both results. *)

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

val atomic_write : string -> string -> int -> (unit, error) result
(** [fsutil.atomic_write(path, text, mode)]: a unique temporary file beside
    [path] (0600, flushed), its mode set, then renamed over [path]; the
    folder created when missing. [Error (Os_error _)] when it fails. *)

val runner_settings_file : string

val plain_folder : string -> bool
(** An absolute, [normpath]-shaped path of at most 1024 bytes once written as
    JSON, with no control, format, surrogate, private-use, unassigned or
    separator character; text that is not UTF-8 is not one. *)

val add_recent_folders :
  string -> string list -> newest:bool -> (string list, error) result
(** Never repairs: a file that cannot be read whole, or of another version, is
    an error and is left as it is. *)

val read_runner_settings : string -> Launch_json.t
(** [read_runner_settings]: [{"operator_name", "recent_folders"}], each its
    stored value when valid, else its default; a missing, unreadable or broken
    file, of any version, gives the defaults. *)

val write_runner_settings :
  string -> Launch_json.t -> (Launch_json.t, error) result
(** [write_runner_settings]: the owner's changes (a non-empty object of
    [operator_name] only: NFC, trimmed, at most 40 code points, no hidden or
    invisible character, at most 3 combining marks in a row) merged over the
    stored object, every other key kept, written atomically ([0600]); a file
    that cannot be read is replaced, one of another version refused
    ({!Other_runner_version}). {pre}The caller serialises the writes. *)

(** {1 Agent launch options} *)

val agent_options_file : string

type options = (Launch_agent.Preset.t * string list) list
(** In the file's order; each list holds 1 to 32 tokens of 1 to 512 code points,
    without newline, carriage return or NUL. *)
type named_options = (string * string list) list

val parse_agent_options : Launch_json.t -> (options, error) result
val load_agent_options : string -> (options * revision option, error) result

val write_agent_options :
  string ->
  changes:options ->
  expected:string option ->
  (options * revision, error) result
(** An empty token list removes the preset. [expected] must be the current
    revision ([None]: no file yet). *)

module With_catalogue (Catalogue : sig val presets : string list end) : sig
  val known_presets : string list
  val enabled_agents : t -> string list
  val parse : home:string -> Launch_json.t -> (t, error) result
  val defaults : home:string -> (Launch_json.t, error) result
  val doctor : t -> string
  val load_with_revision : env:(string -> string option) -> home:string -> (t * revision option, error) result
  val load_from_env : env:(string -> string option) -> home:string -> (t, error) result
  val validate_update : home:string -> deny:string list -> agents:Launch_json.t -> roots:Launch_json.t -> (t, error) result
  val write_update : env:(string -> string option) -> home:string -> deny:string list ->
    agents:Launch_json.t -> roots:Launch_json.t -> expected:string -> applied:revision option -> (t * revision, error) result
  val parse_agent_options : Launch_json.t -> (named_options, error) result
  val load_agent_options : string -> (named_options * revision option, error) result
  val write_agent_options : string -> changes:named_options -> expected:string option -> (named_options * revision, error) result
end
(** Catalogue-bound settings reuse the same schema, root checks, byte limits,
    revisions and atomic replacement. Unknown presets remain refused. The
    top-level functions retain the legacy builtin catalogue for compatibility. *)
