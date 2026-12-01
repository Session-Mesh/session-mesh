(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The mesh session a process runs in ([localmesh.current_session]): the
    process ancestry is the evidence; an inherited [MESH_SESSION] only counts
    when the ancestry says nothing and it names a live session. *)

val find :
  shells:(int * string) list ->
  parent:(int -> int option) ->
  pid:int ->
  named:string option ->
  string option
(** [shells] maps the pid of each session's shell to its name. The walk goes up
    from [pid] while it is above 1, through [parent] ([None]: unknown, the walk
    ends), and returns the name of the first shell met; otherwise [named] when
    it is a listed session's name. *)
