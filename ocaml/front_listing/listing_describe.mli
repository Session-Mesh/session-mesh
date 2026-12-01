(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [discover.snapshot], [discover.describe] and [discover.external_sessions] on
    Linux, the agent fields from the adapters of [mesh-sessions]
    ([ocaml/mesh_sessions]: Claude and Codex).

    {b Fails closed.} A session (mesh or external) whose agent has no adapter
    here (Pi, OpenCode, Gemini, Antigravity, Copilot, Vibe) raises
    {!Unsupported_agent}: the round then publishes nothing and writes no file,
    where a description without the agent's conversation would be recorded in
    the recovery snapshot and lose it at the next restore. *)

type json = Yojson.Safe.t

exception Unsupported_agent of string
(** The agent type no adapter describes. *)

type t
(** The adapters with their caches, and [HOST_PIDS]: the parents of the mesh
    sessions, whose other children are not external terminals. Kept across
    rounds. *)

val create : home:string -> self_pid:int -> t

type round
(** One process table ([discover.snapshot]) and what was read from it. *)

val round : t -> sessions:int -> round
(** Read the process table and prepare the adapters, their caches bounded for
    [sessions] listed sessions and some external terminals. Blocks: run it in a
    system thread.
    @raise Failure when the table cannot be read. *)

val note_host_parents : t -> round -> json list -> unit
(** [HOST_PIDS.add(procs[s["pid"]][2])] for the listed sessions. *)

val describe : t -> round -> name:string -> created:float -> pid:int -> json
(** [discover.describe(procs, pid)]: [{"cwd", "cmd", "agent"}].
    @raise Unsupported_agent *)

val proc_start : int -> float
(** [discover.proc_start]: 0 when it cannot be read. The clock rate is the
    kernel's (AT_CLKTCK, as [os.sysconf("SC_CLK_TCK")]). *)

val external_sessions : t -> round -> json list
(** [discover.external_sessions(procs, exclude_parents={own pid, *HOST_PIDS})],
    without the [pending] field (the idle watcher's). In table order.
    @raise Unsupported_agent *)
