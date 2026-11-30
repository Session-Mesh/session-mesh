(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Which process of a terminal is an agent, and the conversation ids the rules
    of [discover.py] accept. *)

type kind = Claude | Codex | Pi | Opencode | Gemini | Agy | Vibe | Copilot

val to_string : kind -> string
val of_string : string -> kind option

val of_argv : string list -> kind option
(** [_agent_of_argv]: the base name of argv[0]; node scripts for Pi and
    Gemini. Arguments are bytes; invalid UTF-8 is dropped, as
    [decode(errors="ignore")] does. *)

val of_process : Process_table.stat -> cmdline:(unit -> string list) -> kind option
(** [is_agent]: the process name first ([vibe-rs] is Vibe), then argv. *)

val session_agent :
  Process_table.t -> cmdline:(int -> string list) -> int -> (int * kind) option
(** The outermost agent process of terminal session [sid], preferring the
    foreground process group, then the lowest pid; a helper whose parent is an
    agent of the same session is not outermost. *)

val foreground : Process_table.t -> int -> int
(** [foreground procs sid]: the foreground process group of the session's
    leader when it is a process of the table, else [sid]. *)

(** Conversation ids. Each predicate is [re.fullmatch]. *)

val is_uuid : string -> bool
val is_opencode_id : string -> bool
(** [ses_[0-9A-Za-z]{8,60}] *)

val is_agy_id : string -> bool

val argv_opencode_session : string list -> string option
(** [-s X], [--session X] or [--session=X]. *)

val argv_copilot_session : string list -> string option
(** [--resume=X], [--resume X], [-r X], [--session-id X]; a name that is not a
    UUID names none. *)

val argv_vibe_session : string list -> string option
(** [--resume X] or [--resume=X]. *)

val drop_duplicate_guessed_ids : Yojson.Safe.t list -> Yojson.Safe.t list
(** [drop_duplicate_guessed_ids] on descriptions (objects with an ["agent"]):
    a guessed id loses to an observed one, two guesses of one id are both
    dropped, an id read from launch arguments is dropped with every session
    sharing it; the agent's [session_id] and [identity_source] become null. *)
