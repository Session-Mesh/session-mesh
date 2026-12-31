(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What [agentmcp.py] works out at import time and the command builders put
    into every Claude and Codex command: the event helper, the hook table of
    [agent-hooks.json], the project context hook, and the installed MCP bridges.
    Python works out the bridge paths from the process environment at import,
    and the project reader's path and switch from it at each build; here all are
    read once by {!load} from [env], which must be the environment the server
    keeps (Python's [os.environ], not changed after start). Whether a helper is
    installed (executable) is checked at each {!servers} and {!project_hooks}
    call, as Python checks it at each build. *)

type t

type hook = {
  event : string;  (** The agent's native event name. *)
  argv : string list;
}

type error =
  | Relative_bin_dir  (** [MESH_BIN_DIR] is set and not absolute. *)
  | Bad_hook_table of string  (** [agent-hooks.json] lacks what is read. *)
  | Switch_unresolved of string
      (** [Path(...).resolve()] of the opam switch or of [source_dir] raised: a
          symbolic link loop, a NUL, links nested too deep. *)

val error_message : error -> string

val runtime_bin :
  env:(string -> string option) -> source_dir:string -> (string, error) result
(** [agentmcp.runtime_bin()]: [MESH_BIN_DIR] normalised, or [source_dir/bin]. *)

val mesh_executable :
  env:(string -> string option) ->
  source_dir:string ->
  string ->
  (string, error) result
(** [agentmcp.mesh_executable(name)], read now: the bundled program when
    [MESH_BIN_DIR] is set or it is a file, else the opam switch's. *)

val load_from_process : source_dir:string -> hooks:Launch_json.t -> (t, error) result
(** Read installation settings and the project switch named by the hook table. *)

val load :
  env:(string -> string option) ->
  source_dir:string ->
  hooks:Launch_json.t ->
  (t, error) result
(** [env] is the process environment as Python saw it at import; [source_dir]
    the directory of [agentmcp.py] (the repository or the release), [hooks] the
    decoded [agent-hooks.json]. Reads the file system the way
    [agentmcp.mesh_executable] and [_is_executable] do. *)

val event_helper : t -> string
(** The state hook program, absolute: [runtime_bin/mesh-event] when
    [MESH_BIN_DIR] is set or that file exists, else the native [mesh-event]
    of the opam switch (a source checkout without bin/mesh-event). *)

val claude_tui : t -> string
(** [resumeargs._claude_tui()]: the [tui] value a Mesh-built Claude command
    sets when its settings name none, from [MESH_CLAUDE_TUI]: ["default"] when
    that is exactly [default], else ["fullscreen"]. *)

val notes_enabled : t -> bool

val board : t -> string
(** [agentmcp.BOARD_MCP]: the board bridge's path, installed or not. *)

val work : t -> string
(** [agentmcp.WORK_MCP]. *)

val state_hooks : t -> Launch_agent.Agent.t -> (string * string option) list
(** [agentmcp.hook_entries(agent, "state")] as (native event, label), in the
    table's order; the label is [None] when the row has none. *)

val timeout : t -> Launch_agent.Agent.t -> Launch_json.t option
(** [agentmcp.hook_timeout(agent)]; [None] for a row whose timeout is [null]
    or missing (Python raises there). *)

val claude_state_events : t -> string list

val claude_timeout : t -> Launch_json.t
(** [hook_timeout("claude")] as the JSON number of the table. *)

val codex_timeout : t -> string
(** [str(hook_timeout("codex"))]. *)

val project_hooks : t -> Launch_agent.Agent.t -> hook list
(** [agentmcp.project_context_hooks(agent)]. *)

type server = {
  name : string;
  command : string;
  args : string list;
  env : (string * string) list;  (** Literal values only. *)
  env_names : string list;
}

val servers : t -> Launch_agent.Agent.t -> server list
(** [agentmcp.mesh_servers(kind)] with no reach: none without the board bridge;
    the board, then the tracker when it is installed. *)
