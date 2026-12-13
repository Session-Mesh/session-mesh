(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server.EventState]: process-local hook hints keyed by the live token
    incarnation. Not persisted. Time is an argument ([mono] is
    [time.monotonic()], [wall] is [time.time()]); nothing here reads a clock.

    A state is mutable and single-owner: the caller serialises access (the
    Python object is used from the event loop only). *)

module Incarnation : sig
  type t
  (** A session name and the nonce of the token that reported for it: an
      event of an earlier incarnation of a reused name never reaches a later
      one. *)

  val make : name:string -> nonce:string -> t
  val name : t -> string
end

type t

val create : unit -> t

val bucket_capacity : int
(** 30 *)

val bucket_rate : float
(** 10 tokens per second *)

val dedup_max : int
(** 64 *)

val take_token : t -> Incarnation.t -> mono:float -> bool
(** The per-incarnation token bucket; an invalid envelope spends a token too
    (the caller takes it before decoding). *)

val duplicate : t -> Incarnation.t -> string option -> bool
(** Whether this event id was seen among the last [dedup_max] of the
    incarnation; records it otherwise. [None]: never a duplicate. *)

type foreign = Foreign_source | Foreign_conversation

val foreign_reason : foreign -> string
(** ["foreign_source"] or ["foreign_conversation"]. *)

val foreign : t -> Incarnation.t -> Hook_event.t -> agent:string option -> foreign option
(** Why the event does not speak for the session's agent, or [None]. For an
    agy session the first conversation reported is pinned. *)

val apply :
  t -> Incarnation.t -> Hook_event.t -> pi_process:(int * float) option -> bool
(** Keep the newest event; [false] when it is older than the current one.
    [pi_process]: the foreground Pi (pid, start time) whose own event
    numbers order the events. *)

val current_type : t -> Incarnation.t -> Hook_event.kind option

val idle_since : t -> Incarnation.t -> wall:float -> mono:float -> float option
(** When the incarnation last reported a finished turn; withdrawn when the
    wall clock stepped back since the receipt by more than one second. *)

val idle_generation : t -> Incarnation.t -> wall:float -> mono:float -> int option
val still_idle : t -> name:string -> int option -> bool

val report : t -> Yojson.Safe.t
(** The aggregate, content-free shadow report. *)

val expose :
  ?prune:bool -> ?read_at:float -> t -> mesh:Yojson.Safe.t list -> raw:Yojson.Safe.t list -> Yojson.Safe.t list
(** [expose]: each mesh entry gets its incarnation's ["hook"] (or [null]),
    the comparison with the discovery heuristic is counted, and, unless
    [~prune:false], the entries of incarnations the host no longer lists are
    forgotten. [read_at] is the monotonic time before the host read: events
    received at or after it survive an older list that omits their incarnation. *)
