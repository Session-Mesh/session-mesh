(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A failed system call as Python's [OSError] reports it: the texts the launch
    helpers put in an HTTP answer ([str(exc)], [exc.strerror], the class name)
    are written from these values. *)

type filename =
  | Path of string
  | Fd of int
      (** [os.fdopen(fd)] names the descriptor: [repr] writes the number. *)

type t = {
  error : Unix.error;
  filename : filename option;
  filename2 : string option;
}

val make : ?filename2:string -> Unix.error -> string -> t
val of_fd : Unix.error -> int -> t

val strerror : t -> string
(** [exc.strerror]: the C library's message ([Unix.error_message]). *)

val errno : t -> int
(** [exc.errno], with Linux's numbers ([EUNKNOWNERR n] is [n]). Runtime-only:
    another kernel numbers some errors differently. *)

val to_string : t -> string
(** [str(exc)]: [[Errno N] strerror], then [: 'filename'] and [ -> 'filename2']
    as [repr] writes them. *)

val class_name : t -> string
(** [type(exc).__name__]: the subclass [OSError(errno, ...)] builds
    ([PermissionError], [FileNotFoundError], [FileExistsError],
    [NotADirectoryError], [IsADirectoryError], ...), else [OSError]. *)

val is : Unix.error -> t -> bool
