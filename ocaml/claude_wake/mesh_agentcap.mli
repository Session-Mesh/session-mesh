(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Mesh's static, fail-closed integration capabilities for interactive CLIs,
    and the entry points it recognises for an agent's command line. Port of
    [agentcap.py]. The agents and features are closed variants: an unknown agent
    or feature cannot be asked about, so the Python [UnsupportedCapability] for
    those cases has no counterpart; the strings of the wire are parsed once by
    {!agent_of_string} and {!feature_of_string}. *)

type agent = Claude | Codex | Opencode | Agy | Copilot | Gemini | Pi | Vibe
type feature = Board_mcp | History | Resume | Structured_output
type status = Supported | Unavailable | Unknown

val agents : agent list
val features : feature list
val agent_of_string : string -> agent option
val agent_name : agent -> string
val feature_of_string : string -> feature option
val feature_name : feature -> string
val status_name : status -> string
val status : agent -> feature -> status

type unsupported = { agent : agent; feature : feature; status : status }

val require_supported : agent -> feature -> (unit, unsupported) result

val codex_subcommands : string list
(** The Codex 0.169 subcommand words, [resume] excluded. *)

val entry_args : agent -> string list -> string list option
(** The arguments that follow the entry point of an [agent] started with the
    given words, or [None] when the shape is not recognised: the agent's own
    binary (basename equal to its name, [vibe-rs] for Vibe), Claude's versioned
    native binary [.../claude/versions/X.Y.Z],
    [node <abs>/@anthropic-ai/claude-code/cli.js] and the Codex, OpenCode and
    Gemini equivalents, and [npx]/[bunx] [[-y]] [package[@version]]. *)

val shell_command_index : string list -> int option
(** The index of the command string of a shell run with [-c] ([sh -c],
    [bash -lc]...). *)
