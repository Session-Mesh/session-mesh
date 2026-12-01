(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The pure parts of [mesh-attach]: what its words mean, the texts it prints
    and the names it gives new sessions. *)

(** What the first argument asks for; the others are ignored, as in the script.
*)
type command =
  | Help  (** [-h] or [--help] as the first argument. *)
  | List_sessions  (** [-l] as the first argument. *)
  | Attach of string  (** Any other first argument is a session name. *)
  | New_session  (** No argument. *)

val command_of_args : string list -> command

val help : string
(** The docstring of the script, stripped: what [-h] prints. *)

val reset_modes : string
(** The bytes written to the terminal on the way out: alternate screen, mouse
    reporting, bracketed paste, cursor keys, keyboard protocols, cursor shown.
*)

val lost_status : int
(** 3: the exit status when the PTY host goes away (the bashrc hook then keeps
    the shell). *)

val name_taken : string
(** What the host answers to ["new"] when the name exists. *)

(** The platform's way to start the PTY host, for the hint. *)
type start_hint = Systemd | Launchd of { uid : int }

val start_hint_text : start_hint -> string
(** The command (or commands) the message "ptyhost is not responding (...)"
    names. *)

val start_hint_of_platform : Mesh_platform.platform -> uid:int -> start_hint

val unique_name : taken:string list -> string -> string
(** A free session name for a base: runs of other characters become ["-"], the
    ends are trimmed of ["-"], it keeps 32 characters (["term"] when nothing is
    left), and ["-2"], ["-3"]... are appended while it is taken. *)

val base_name : cwd:string -> string
(** ["<last component of cwd, or home>-term"]. *)

type row = {
  name : string;
  cwd : string;
  attached : string;
  label : string option;
  folder : string option;
}
(** One line of [mesh-attach -l]. *)

val list_line : home:string -> row -> string
(** [name] padded to 28 characters, the working directory with every occurrence
    of the home directory shown as [~], the number attached, then the label and
    folder when there are some; without trailing whitespace. *)
