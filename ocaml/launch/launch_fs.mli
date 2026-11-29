(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The only files the command builders read: a Claude [--settings] path
    named by a saved command, and the hooks file of a Copilot plugin
    directory. A first-class module, so that tests pass a double. *)

type text =
  | Text of string  (** The whole file, valid UTF-8, within the bound. *)
  | Too_large
  | Unreadable  (** Missing, not a regular file, an I/O error, not UTF-8. *)
  | Home_unknown
      (** [~user] that names no user: [Path.expanduser] raises
          [RuntimeError], which nothing in [resumeargs.py] catches. *)

module type S = sig
  val read_bounded : string -> max_bytes:int -> text
  (** [fsutil.read_bounded(path, max_bytes)] on [Path(path).expanduser()].
      A FIFO or other special file is [Unreadable] without blocking (Python's
      [open] would block on a FIFO). *)

  val read_prefix : string -> max_bytes:int -> string option
  (** [open(path, "rb").read(max_bytes)], [None] on [OSError]; a special
      file is [None]. *)
end

type t = (module S)

val real : env:(string -> string option) -> t
(** The file system, [~] expanded from [env "HOME"] (else the password
    database), as [os.path.expanduser] does. *)

val pathlib_str : string -> string
(** [str(Path(p))]: repeated slashes collapsed (two leading ones kept), [.]
    components and a trailing slash removed, [.] for the empty path. *)

val normpath : string -> string
(** [os.path.normpath]. *)
