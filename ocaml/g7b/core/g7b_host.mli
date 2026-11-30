(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The lifecycle code's view of the PTY host: one request, one reply, over any
    transport (the Unix socket of [mesh-ptyhost], or the scripted double of the
    tests). [host] is server.py's [host()]: the transport's failures become the
    exception classes the callers tell apart, and an [{"error": ...}] reply a
    400. *)

(** How a request failed in the transport ([ptyhost.request]). *)
type failure =
  | Not_sent  (** [ptyhost.NotSent]: the connection failed, nothing was sent. *)
  | Bad_reply  (** [ValueError]: a reply that is not a frame of JSON. *)
  | Unreachable  (** [OSError], [IncompleteReadError], a timeout. *)
  | Cancelled  (** The caller was cancelled while waiting. *)

module type TRANSPORT = sig
  val request : ?timeout:float -> Yojson.Safe.t -> (Yojson.Safe.t, failure) result
  (** [timeout]: seconds instead of the default, for a longer operation. *)
end

module type CLOCK = sig
  val monotonic : unit -> float
  (** [time.monotonic()] and the loop's [time()]. *)

  val wall : unit -> float
  (** [time.time()]. *)

  val sleep : float -> (unit, G7b_error.t) result
  (** [asyncio.sleep]: [Error Cancelled] when cancelled. *)
end

val not_responding : string

module type HOST = sig
  val host : ?timeout:float -> Yojson.Safe.t -> Yojson.Safe.t G7b_error.r
  val list : unit -> Yojson.Safe.t list G7b_error.r
  (** [await host({"op": "list"})], iterated: a reply that is not iterable is a
      [Crash], as the Python's [for]. *)
end

module Make (T : TRANSPORT) : HOST

val op : string -> (string * Yojson.Safe.t) list -> Yojson.Safe.t
(** [{"op": op, ...}] in this key order. *)
