(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [discover.snapshot], [discover.describe] and [discover.external_sessions] on
    Linux, every agent kind described by {!Mesh_agent_discover} as
    [discover.py] describes it. *)

type json = Yojson.Safe.t

type t
(** The describer with its caches, and [HOST_PIDS]: the parents of the mesh
    sessions, whose other children are not external terminals. Kept across
    rounds. *)

val create :
  claude_root:(string -> string option) ->
  home:string -> cache_dir:string option -> getenv:(string -> string option) -> self_pid:int -> t

val create_with_registry : registry:Client_registry.t ->
  home:string -> cache_dir:string option -> getenv:(string -> string option) -> self_pid:int -> t
(** Instantiate each registered client's private observation state. *)

val client_capabilities : t -> json
(** Presentation policy from the same registry used to classify discovered processes. *)
val known_client : t -> string -> bool
(** Declaration membership in this describer's registry. For provenance display only. *)
val known_notice : t -> string -> bool
(** Notice ownership in this describer's registry, including startup notices
    without a discovered agent. Presentation admission only. *)

type round
(** One process table ([discover.snapshot]) and its listing scope
    ([discover.listing_scope]). *)

val round : t -> sessions:int -> round
(** Read the process table. Blocks: run it in a system thread.
    @raise Failure when the table cannot be read. *)

val round_of_table : t -> Mesh_agent_round.t -> round
(** Build all client views over one existing immutable process table. *)

val finish : t -> unit
(** The end of [listing_scope]: [save_rollout_meta]. *)

val note_host_parents : t -> round -> json list -> unit
(** [HOST_PIDS.add(procs[s["pid"]][2])] for the listed sessions. *)

val describe : t -> round -> account:json -> pid:int -> json
(** [discover.describe(procs, pid)]: [{"cwd", "cmd", "agent"}].
    @raise Mesh_agent_discover.Describe_failed where Python raises. *)

val proc_start : int -> float
(** [discover.proc_start]: 0 when it cannot be read. *)

val external_sessions : t -> round -> json list
(** [discover.external_sessions(procs, exclude_parents={own pid, *HOST_PIDS})],
    without the [pending] field (the idle watcher's). In table order. Test
    instances only list terminals started via [script] by the designated test process.
    @raise Mesh_agent_discover.Describe_failed *)
