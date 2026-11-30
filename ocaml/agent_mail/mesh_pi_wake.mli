(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The pure core of the Pi wake transport ([piwake.py]): which Pi session has
    an open wake stream, the one-slot queue of notices to it, and the
    acknowledgement of each notice within its time to live.

    Not here: the HTTP response, the NDJSON writes (a [{"ready":true}] line, one
    line per {!item}, a [{"heartbeat":true}] line after 15 s without one) and
    the timers. The state is owned by the process that serves the stream (the
    front server after the cutover); it is not persisted.

    Time is an argument: an unacknowledged notice expires [ttl_seconds] after it
    was queued, and every operation first drops the notices that expired
    ({!next_expiry} tells the caller when to look again). *)

open Mesh_mail_ids

val ttl_seconds : float
val max_pending : int

type t
type connection

val create : changed:(unit -> unit) -> t
(** [changed] is the dispatcher's trigger. *)

type item = Notice of { notification_id : Hex32.t; count : int } | Close

val connected : t -> Identity.t -> bool

val connect :
  t -> Identity.t -> (connection, [ `Closing | `Already_connected ]) result
(** Registers the stream and calls [changed]; Python answers 503 and 409. *)

val take : connection -> item option
(** The queued item, if any (the slot holds one). *)

val disconnect : t -> connection -> unit
(** Removes the connection if it is still the registered one, forgets its
    pending notices, calls [changed]. *)

val close : t -> unit
(** No new stream; every connection receives {!Close} (replacing a queued
    notice). *)

type notified = Not_connected | Not_confirmed | Accepted

val notify :
  t ->
  now:float ->
  name:Name.t ->
  created:Stamp.t ->
  notification_id:Hex32.t ->
  count:int ->
  notified
(** [Accepted] only for a notice already confirmed by {!acknowledge}, once;
    otherwise the notice is queued (if the slot is free and fewer than
    {!max_pending} wait) and the answer is [Not_confirmed]. *)

val acknowledge : t -> now:float -> Identity.t -> Hex32.t -> bool
(** [true] when that notice was pending; calls [changed]. *)

val sweep : t -> now:float -> unit
(** Drop the notices whose time to live has run out (calls [changed] for each);
    every other operation does it first. *)

val next_expiry : t -> float option
