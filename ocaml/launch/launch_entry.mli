(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Where an agent's own arguments start in a saved command line
    ([agentcap.entry_args]) and where a shell carries a command string
    ([agentcap.shell_command_index]). Codex is read by
    {!Mesh_agent_codex_argv.entry_args}, the same rule. *)

val entry_args : Launch_agent.Resumable.t -> string list -> string list option
(** The words after the entry point, or [None] for a shape that is not
    recognised: the agent's binary (basename; [vibe-rs] for Vibe), Claude's
    versioned native binary ([.../claude/versions/<d>.<d>.<d>], [\d] being any
    Unicode decimal digit of Unicode 15.0, as Python 3.12 reads it), [node]/[nodejs] with the package's
    absolute entry script, Gemini's [node [options] /.../gemini], [npx]/[bunx]
    [[-y|--yes]] [package[@version]]. *)

val shell_command_index : string list -> int option
(** The index of the command string of [sh|bash|dash|zsh -c...]. *)
