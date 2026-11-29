(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A command line as typed arguments, rendered to words once, by {!render}.
    Every word comes either from Mesh (the program, its own flags and the
    values it builds) or from the saved command ({!Saved}), copied as the
    grammar kept it: no code adds a flag by building a string. *)

type conversation
(** The conversation a resume names. *)

val conversation : string -> conversation option
(** Any text without NUL ([resumeargs] does not check it; an argv cannot
    carry NUL). *)

val conversation_text : conversation -> string

type flag =
  | Resume  (** [--resume] *)
  | Session  (** [--session] *)
  | Conversation_flag  (** [--conversation] *)
  | Resume_subcommand  (** [resume] (Codex) *)
  | Standalone  (** [--standalone] (OpenCode 2) *)
  | No_alt_screen  (** [--no-alt-screen] (Codex) *)
  | Config  (** [-c] (Codex) *)
  | Hook_trust_bypass
      (** [--dangerously-bypass-hook-trust]: only {!Launch_resume.codex_args}
          adds it, at the end of every Codex command, as [resumeargs] does. *)
  | Yolo  (** [--yolo]: only the [codex-yolo] preset. *)
  | Settings  (** [--settings] (Claude) *)
  | Mcp_config  (** [--mcp-config] (Claude) *)
  | Extension  (** [-e] (Pi) *)

type value =
  | Settings_json of string  (** A Claude settings object Mesh merged. *)
  | Config_item of string  (** A Codex [key=value] override Mesh writes. *)
  | Mcp_json of string  (** Claude's [--mcp-config] value. *)
  | Builtin_mcp  (** [builtin:mcp] (Pi). *)

type arg = private
  | Program of Launch_agent.Agent.t
  | Flag of flag
  | Resume_equals of conversation  (** [--resume=<id>] (Copilot). *)
  | Conversation of conversation
  | Value of value
  | Saved of string  (** A word of the saved command, kept by the grammar. *)

val program : Launch_agent.Agent.t -> arg
val flag : flag -> arg
val resume_equals : conversation -> arg
val conversation_arg : conversation -> arg
val value : value -> arg

val saved : string list -> arg list
(** Words of a saved command the grammar kept, in order. *)

val word : arg -> string
val render : arg list -> string list
