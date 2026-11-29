(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The vocabulary of a command line Mesh builds: the conversation a resume
    names, Mesh's own flags and the values it builds. The arguments themselves
    ({!Launch_resume.Arg}) are constructed only by {!Launch_resume}, which owns
    the saved words and the two flags that lift a safety check ({!bypass}); no
    code adds a flag by building a string. *)

type conversation
(** The conversation a resume names. *)

val conversation : string -> conversation option
(** Any text without NUL ([resumeargs] does not check it; an argv cannot carry
    NUL). *)

val conversation_text : conversation -> string

type flag =
  | Resume  (** [--resume] *)
  | Session  (** [--session] *)
  | Conversation_flag  (** [--conversation] *)
  | Resume_subcommand  (** [resume] (Codex) *)
  | Standalone  (** [--standalone] (OpenCode 2) *)
  | No_alt_screen  (** [--no-alt-screen] (Codex) *)
  | Config  (** [-c] (Codex) *)
  | Settings  (** [--settings] (Claude) *)
  | Mcp_config  (** [--mcp-config] (Claude) *)
  | Extension  (** [-e] (Pi) *)

val flag_word : flag -> string

(** The flags that lift a safety check. A value of this type is harmless: only
    {!Launch_resume} turns one into an argument. *)
type bypass =
  | Hook_trust_bypass
      (** [--dangerously-bypass-hook-trust]: at the end of every Codex command,
          after the saved words with every copy of it removed
          ({!Launch_resume.codex_args}), as [resumeargs] adds it. *)
  | Yolo
      (** [--yolo]: only the [codex-yolo] preset
          ({!Launch_resume.Arg.preset_bypass}). *)

val bypass_word : bypass -> string

type value =
  | Settings_json of string  (** A Claude settings object Mesh merged. *)
  | Config_item of string  (** A Codex [key=value] override Mesh writes. *)
  | Mcp_json of string  (** Claude's [--mcp-config] value. *)
  | Builtin_mcp  (** [builtin:mcp] (Pi). *)

val value_word : value -> string
