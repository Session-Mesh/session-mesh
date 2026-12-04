(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Functions of server.py (and the parts of agentmcp.py and accountswitch.py
    they call) on the launch path, as they are on main. Every effect is an
    argument: the process environment as a list of pairs ([os.environ]), the
    system as {!Lh_sys.t}, and the file reads the Python makes as closures.
    Errors are the HTTP exceptions the Python raises ({!G7b_error.Http}), and
    [Crash] for an exception that is not one (aiohttp's 500). *)

type json = Yojson.Safe.t
type environ = (string * string) list

(** {1 Codex hook trust} *)

val hook_trust_flag : string
(** [resumeargs.CODEX_HOOK_TRUST_BYPASS]. *)

val codex_hook_trust_executable : Lh_sys.t -> environ -> string option
(** [agentmcp.codex_hook_trust_executable(environ)]: [shutil.which("codex")] on
    [environ]'s [PATH] ([os.defpath] when unset), absolute, whose [--version]
    (run from [/] with only [PATH] and [HOME] of [environ]) is exactly
    [codex-cli X.Y.Z] once stripped, at least 0.135.0. [X], [Y] and [Z] are
    Unicode decimal digits, as Python's [\d]. A failed or undecodable run is
    [None]. *)

val prepare_codex_hook_trust :
  trusted_executable:(unit -> string option) -> string -> string G7b_error.r
(** [server._prepare_codex_hook_trust(command)]. [trusted_executable] is
    [codex_hook_trust_executable(ptyhost.clean_env())], called only when the
    command is [codex] with the flag as a word. The command comes back as it is
    when the flag is not in its text, not a word of it, or the first word is not
    [codex]; else [shlex.join] of the executable and the other words (the flag
    kept), or, without an executable, of the words without the flag. [Crash]
    when [shlex.split] refuses the text. *)

(** {1 Home directory} *)

val path_home : environ -> string option
(** [Path.home()] of Python 3.12 (the version server.py runs on): [HOME] (even
    empty) else the password entry, trailing slashes removed, [/] when nothing
    is left; [None] where Python raises [RuntimeError]: no entry, or a result
    starting with [~]. Python 3.13 and later refuse only a result that is
    exactly [~] (a [HOME] of [~name] is then taken as a relative path). *)

val is_home_directory :
  home:(unit -> string option) ->
  realpath:(string -> string option) ->
  string ->
  bool
(** [server._is_home_directory(cwd)]: [realpath(cwd) == realpath(Path.home())].
    [home] is {!path_home} of the process environment; [realpath] is
    [os.path.realpath] (not strict), [None] where it raises. *)

(** {1 Default account} *)

val validate_default_restore :
  environ:environ ->
  known_agent:string option ->
  revision:string ->
  unit G7b_error.r
(** [server._validate_default_restore(agent, revision)]: 409
    ["Default account context changed; resume refused"] for a revision that is
    not 64 lowercase hex digits or differs from
    [accountswitch.default_context(agent, environ)]; 409
    ["Default account context unavailable; resume refused"] when that context is
    refused (an override set, a relative folder, an agent other than claude and
    codex). *)

val configuration_launch_context : json -> json
(** Pin the selected store/layout while retaining shell provider credentials.
    This is not a provider identity for account switching. *)

val default_switch_context :
  environ:environ ->
  agent:string ->
  expected_revision:string option ->
  json G7b_error.r
(** [server._switch_profile_context("default", agent, expected_revision)] with
    no observed agent and no source: 409 for opencode and pi (two named profiles
    required); for claude and codex the context
    [{"backend", "id", "label", "env", "roots", "unset", "context_revision"}]
    built from [accountswitch.default_context(agent, environ)] (in that key
    order); 409 when that context is refused or its revision differs from
    [expected_revision]. *)

(** {1 Profile launch} *)

type profile = { env : (string * string) list; unset : string list }
(** The [env] (in order) and [unset] of a launch context. *)

val profile_of_json : json -> profile option
(** A context object whose ["env"] is an object of strings (a repeated key keeps
    its first place and last value, as [json.loads]) and ["unset"] a list of
    strings; [None] otherwise. *)

val profile_environ : environ:environ -> profile -> environ
(** [server._profile_environ(context, agent)]: [environ] without the [unset]
    names, then updated with [env] (a present key keeps its place, a new one is
    appended). *)

val profile_command : string -> profile option -> string
(** [server._profile_command(command, context, agent)]:
    [env -u NAME ... KEY=quoted ... command], or the command itself without a
    context. *)

val pi_command :
  extension:string ->
  selected_transcript:(string -> string -> bool) ->
  runtime:Lh_pi.runtime ->
  session_dir:string option ->
  string ->
  string G7b_error.r
(** [server._pi_command(command, runtime, session_dir)]. [extension] is the path
    of [pi_mesh_wake.mjs] beside server.py;
    [selected_transcript path session_dir] is [server._selected_pi_transcript]
    (read only for the one [--session] value with a session directory). An empty
    [session_dir] is no directory. 400 ["Non-canonical Pi command"] when the
    first word is not [pi]; 409 for a competing session option or a [--session]
    outside the selected profile; [Crash] when [shlex.split] refuses the text.
*)

(** {1 Launch options} *)

val parse_launch_options :
  enabled:string list -> kind:string -> json option -> string list G7b_error.r
(** [server.parse_launch_options(kind, value)] as [api_new] calls it, with
    [enabled] the keys of [AGENT_PRESETS] (the enabled presets). [None] is an
    absent field. Lengths count code points. *)

(** {1 Claude board entry} *)

val claude_board_entry : string list -> bool
(** [agentmcp.strip_board("claude", argv) != argv]: some [--mcp-config]
    value (after the flag, up to the next word starting with [-], or after
    [--mcp-config=]) is a JSON object whose [mcpServers] object names a board
    server ([_is_board_server] for Claude). With [agentmcp.board_available()]
    it is [claudewake._has_board_entry]. *)
