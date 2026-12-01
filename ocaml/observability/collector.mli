(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [Collector] and [enrich] of [observability.py]: a bounded, memory-only
    collector that projects fixed CPU and memory metrics into the management
    listing. Nothing is persisted; no transcript and no argv is read; no pid,
    tick count or path reaches the answer.

    {b Contract.}
    - {b pre} the JSON arguments hold no duplicated object key (decode them
      with {!Wire.decode}).
    - {b post} the answer is the [management] object with its [sessions]
      replaced by the same rows plus a [metrics] member, and an
      [observability] member; every metric is a {!Metric.t}.
    - A process is read only for a row that is a live mesh agent of a
      recognized kind, listed by the host ([raw]), within the first
      {!max_tracked_identities} identities in order, and only when the process
      table before and after the read, and the start times of the shell and
      the agent, name the same agent.
    - {b violators} none can be built: the effects return typed values and the
      metric shapes are closed. *)

val sample_every_seconds : int
(** 10: a cached sample younger than this is reused. *)

val max_tracked_identities : int
(** 200 *)

(** What the collector asks of the machine. Python injects the same four
    functions and reads the clocks of [time]. *)
module type EFFECTS = sig
  val wall_clock : unit -> float
  (** [time.time()] *)

  val monotonic : unit -> float
  (** [time.monotonic()] *)

  val snapshot : unit -> Mesh_discover.Process_table.t option
  (** [discover.snapshot]; [None] where Python catches an [AttributeError],
      [OSError], [TypeError] or [ValueError]. *)

  val association : Mesh_discover.Process_table.t -> shell:Pid.t -> (Pid.t * Agent.t) option
  (** The agent process of the shell's session, [Session_agent.make ()] by
      default. *)

  val read_process : Pid.t -> Procfs.Reading.t option
  val read_start_ticks : Pid.t -> int option
  val clock_ticks : unit -> int option
  (** [_clock_ticks]: [None] when the kernel's rate is unusable. *)
end

type t

val create : (module EFFECTS) -> t
(** An empty collector: no baseline, no cached sample. *)

val reset : t -> unit
(** [reset_for_tests] *)

type error =
  | Non_finite_metric
      (** A lifecycle duration that is not finite (the difference of two huge
          floats): Python's [_metric] raises [ValueError] and the listing
          fails; here the state is kept as Python leaves it and the caller
          decides. *)

val enrich :
  t ->
  ?now:float ->
  ?monotonic:float ->
  raw:Yojson.Safe.t ->
  management:Yojson.Safe.t ->
  listed:bool ->
  unit ->
  (Yojson.Safe.t, error) result
(** [Collector.enrich]. [now] and [monotonic] default to the effects' clocks;
    a non-finite one is as absent. Thread-safe: calls are serialized. *)
