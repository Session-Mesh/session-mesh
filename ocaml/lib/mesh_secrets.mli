(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The private directory and the random tokens of the mesh's secrets (the
    master token, nonces, one-time tokens), as Python's [pathlib] and
    [secrets] give them to the mesh's Python components. *)

val make_directory : ?mode:int -> string -> unit
(** [make_directory ~mode directory] is pathlib's
    [mkdir(mode=mode, parents=True, exist_ok=True)]: the missing parents at the
    default mode (0777, less the umask), [directory] itself at [mode] (default
    0777, less the umask). An existing [directory] is left as it is, its mode
    included.
    @raise Unix.Unix_error when a directory cannot be created. *)

val urandom : int -> string
(** [urandom n] is [n] bytes of [/dev/urandom].
    @raise Sys_error when it cannot be opened or read.
    @raise End_of_file when it ends before [n] bytes. *)

val token_urlsafe : string -> string
(** [token_urlsafe bytes] is [secrets.token_urlsafe]'s encoding of [bytes]:
    base64url without padding, so [secrets.token_urlsafe(n)] is
    [token_urlsafe (urandom n)]. *)
