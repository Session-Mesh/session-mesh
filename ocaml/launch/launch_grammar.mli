(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The option grammar of each resumable agent ([resumeargs._SPEC] and its
    readers): which options of a saved command are kept, dropped, or make the
    resume refused because a restriction could be lost. Words are compared as
    Python compares [str]: lengths and indices are in code points. *)

type kind = Launch_agent.Resumable.t

type category =
  | Keep_value  (** Takes the next word (also [--opt=v], [-Xv]); kept. *)
  | Keep_multi  (** Takes every following non-option word; kept. *)
  | Keep_optional  (** A value only from [on|off|true|false]; kept. *)
  | Keep_flag
  | Drop_value
  | Drop_multi
  | Drop_optional  (** A value when the next word is not an option; dropped. *)
  | Drop_flag

val category : kind -> string -> category option
val table : kind -> (string * category) list
val restrictive : kind -> string list

val subcommands : kind -> string list
(** [GEMINI_SUBCOMMANDS], [agentcap.CODEX_SUBCOMMANDS]... ([[]] for Claude). *)

val category_name : category -> string
(** [keep_value]... as in the Python table. *)

(** Why a resume is refused. *)
type cause =
  | Option of string
      (** An unread option (its name) or ["a word after the first positional"].
      *)
  | Subcommand
  | Launcher

type one_shot = Opencode_run | Codex_exec | Copilot_print | Vibe_prompt

type strict =
  | Missing_value  (** ["missing saved option value"] *)
  | Ambiguous_flag_value  (** ["ambiguous saved flag value"] *)
  | Non_interactive  (** ["non-interactive saved command"] *)
  | Unknown_option  (** ["unknown saved option"] *)
  | Unknown_launcher  (** The executable or saved launch arguments are unknown. *)
  | Dropped_setting of string  (** A restart would discard a launch setting. *)

type error =
  | Weaker of { kind : kind; cause : cause; name : string }
      (** [WeakerResume]: [name] is the restrictive option that would be lost.
      *)
  | One_shot of one_shot  (** [WeakerResume]: nothing to resume. *)
  | Unparsable_shell  (** [WeakerResume]: a shell string [shlex] refuses. *)
  | Strict of strict
      (** [ValueError] of [build_resume_profile]'s strict reading. *)

val message : error -> string
(** [str(exc)], byte for byte. *)

val restriction : kind -> string list -> string option
(** [_restriction] (Codex words first without the configuration that restricts
    nothing, {!Launch_codex_config.without_free}). *)

val refuse_weaker : kind -> string list -> cause -> (unit, error) result
(** [_refuse_weaker]. *)

type kept = Kept of string list | Subcommand_seen

val kept_options : ?restart:bool -> kind -> strict:bool -> string list -> (kept, error) result
(** [_kept_options], without mutating anything. *)

val settings_option_groups :
  kind -> saved:bool -> string list -> string list list * string list
(** [settings_option_groups(kind, argv, saved=...)]. *)

val vibe_one_shot : string -> bool
(** [_vibe_one_shot]. *)

val short_option : kind -> string -> (string * string) option
