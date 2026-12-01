(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [_comm_only_session_agent]: the direct Claude or Codex process of one
    terminal session, found by the [comm] of the process table and never by
    argv.

    {b Contract.} {b pre} none. {b post} the pid is a member of the session of
    the shell, its [comm] is [claude] or [codex], and its parent is not such a
    process of the same session; among several, the foreground process group
    of the session leader first, then the lowest pid. [None] when the shell is
    not the leader of its own session. *)

val find : Mesh_discover.Process_table.t -> shell:Pid.t -> (Pid.t * Agent.t) option

val make : unit -> Mesh_discover.Process_table.t -> shell:Pid.t -> (Pid.t * Agent.t) option
(** [find] with the session index of the last table kept (by physical
    equality: tables are immutable), as [_SESSION_INDEX] does during one
    [enrich]. Not for sharing between threads. *)
