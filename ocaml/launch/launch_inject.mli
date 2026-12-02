(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [agentmcp.inject]: the Mesh servers of this installation added to the
    command that resumes an agent, after any board configuration the saved
    command carried (another installation's, an older one) is removed.

    {b Contract.} pre: [argv] is the resume command ([resumeargs.resume_argv])
    or Pi's [pi --session <path>]. post: Claude gets one [--mcp-config] of the
    current servers (none without the board bridge), every other MCP server it
    named kept; Codex gets the current [-c mcp_servers.*] items and project
    hooks, a user's restrictive limits on a Mesh server kept; Pi gets
    [-e builtin:mcp]; the others are unchanged (their configuration travels in
    the environment). violators: a board configuration that Python's
    [json.loads] or [tomllib] reads and the strict readers here refuse gives
    [Error Unreadable_board_config], never a command that may keep it. *)

type error =
  | Pi_mcp_disabled  (** [ValueError("Pi MCP disabled by the command")]. *)
  | Unreadable_board_config  (** Deviation: Python would read the value. *)

val message : error -> string

val strip_claude_board : string list -> (string list, error) result
(** [agentmcp._strip_claude_board]. *)

val inject : Launch_install.t -> Launch_agent.Agent.t -> string list -> (string list, error) result
