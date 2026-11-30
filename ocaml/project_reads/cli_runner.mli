(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The bounded runner of public Roster and forge programs: [Reader.run] of
    [projectartifacts.py].

    {b pre} the executable is an absolute path; its arguments are built from
    validated parts by the caller.
    {b post} the program ran in its own process group, with stdin on the null
    device; stdout was read to its end within 2 MiB and stderr within 8 KiB;
    the whole group is killed and reaped on every path out, a cancellation
    included, so a descendant of the leader cannot outlive the call.
    {b violators} a missing or relative executable, a program that cannot be
    started, a stream over its limit, a non-zero exit and a reply that is not
    one JSON value (an object, or an array when allowed) are refusals with the
    codes of [projectartifacts.py]; stderr never reaches the result. *)

type t = {
  run :
    allow_list:bool ->
    executable:string option ->
    string list ->
    (Pyjson.json, Refusal.t) result;
}
(** The test double is any value of this record. *)

val output_bytes : int
(** 2 MiB: the stdout limit. *)

val process : mgr:_ Eio_unix.Process.mgr -> t
(** The real runner. The program inherits the environment. *)

val which : path:string option -> string -> string option
(** [shutil.which]: the first directory of [path] (the default path when
    [None]) holding an executable regular file of this name. An empty entry
    names the working directory and gives a relative result, as Python's. *)
