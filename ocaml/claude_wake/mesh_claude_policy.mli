(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Will Claude Code deliver Mesh's wake line without asking the user first?
    Port of [claudepolicy.py]; the rules are those documented there:
    [crossSessionInbound] read from the managed policy, then the command's
    [--settings], then the user's settings; a project can only tighten; with no
    value a session that bypasses permissions gets no socket. Every source Mesh
    cannot read with certainty is a negative answer, never a guess. *)

open Mesh_wake_types

val managed_directory : unit -> Abs_path.t
(** [/Library/Application Support/ClaudeCode] on macOS, else [/etc/claude-code].
*)

type context = {
  managed : Abs_path.t;  (** where the administrator's policy lives *)
  euid : int;
      (** the user that must own a repository root for Claude to read it *)
  host_env : string -> string option;
      (** the server's own environment: [~] expansion and [Path.home] use it, as
          Python did *)
  session_env : (string * string) list;
      (** the environment the session will get *)
}

val default_context : session_env:(string * string) list -> context

val evaluate : context -> argv:string list -> cwd:string -> verdict
(** [argv] starts with [claude]; [cwd] is the session's folder as given. Never
    raises. *)

val delivers_automatically : context -> argv:string list -> cwd:string -> bool
(** [evaluate] is [Delivers_automatically]. *)

(** {1 Reading one settings file} *)

type read_error = Unreadable_file of string

val read_settings :
  string -> ((string * Yojson.Safe.t) list option, read_error) result
(** The object of a JSON file: [Ok None] when there is no such file. A file that
    is unreadable, larger than 1 MiB, not UTF-8 JSON, not an object or not a
    regular file (a FIFO is never waited on) is [Error]. Symbolic links are
    followed, as Claude does. *)
