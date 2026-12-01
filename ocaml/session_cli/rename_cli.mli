(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The program [mesh-rename] ([bin/mesh-rename]): rename a mesh session (a
    label the mesh shows), or file it in a folder, through [POST /api/organize]
    of the local mesh with the master token.

    The order of what happens is the Python script's: the command line (errors
    and [-h] end the run, status 2 and 0), then the PTY host's list (status 1
    when it does not answer), then the target session, then the check that
    something was asked, then the folder operations, then the rename, each of
    them printing its line as soon as it succeeds. *)

module Folder : sig
  type t
  (** A folder name as the command takes it: stripped of surrounding whitespace.
      [None] stands for "no folder". *)

  val of_argument : string -> t option
  (** [None] for a name that is empty once stripped. *)

  val to_string : t -> string
end

module Label : sig
  type t
  (** A display name: the words joined by single spaces, or empty for "back to
      the default name". *)

  val of_words : string list -> t
  val default : t
  val is_default : t -> bool
  val to_string : t -> string
end

(** One request to [/api/organize]. *)
type operation =
  | Folder_add of Folder.t
  | Move of { session : string; folder : Folder.t option }
  | Rename of { session : string; label : Label.t }

val operation_json : operation -> Yojson.Safe.t
(** The body Python sends ([before] is always null). *)

val operation_text : operation -> string
(** [json.dumps] of it, default separators, non-ASCII escaped. *)

type env = {
  host : Pty_host.t;
  getenv : string -> string option;
  pid : int;
  parent : int -> int option;
  read_token : unit -> (string, string) result;
      (** The master token file as bytes, or the text of Python's [OSError]. *)
  post : token:string -> body:string -> Mesh_local_http.outcome;
      (** [POST /api/organize] with [Authorization: Bearer <token>], at most ten
          seconds; the port's own error is reported by [port_error]. *)
  port_error : unit -> string option;
      (** The refusal of an invalid [MESH_PORT], checked once the token is read.
      *)
  out : string -> unit;  (** A line on standard output. *)
  err : string -> unit;  (** Text on standard error, newline included. *)
}
(** The effects. *)

val run : env -> string list -> int
(** The exit status. *)
