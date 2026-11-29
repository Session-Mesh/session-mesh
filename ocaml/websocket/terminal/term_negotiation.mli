(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What a terminal WebSocket request asks for in its query, checked in the
    order of [ws_term] in [server.py] (after the name and Origin, before the PTY
    attachment), each refusal a 400 with [ws_term]'s text.

    The values are abstract: an incarnation is a finite positive float, an
    acknowledged-input id, slot, generation and actor nonce match [ws_term]'s
    patterns and bounds. A negotiation with acknowledged input carries the
    binding of its version only, so a v1 request cannot carry a v2 slot. *)

module Incarnation : sig
  type t
  (** The session's [created] time: finite and positive. *)

  val of_float : float -> t option
  val to_float : t -> float
  val equal : t -> t -> bool
end

module Ack_id : sig
  type t
  (** [[A-Za-z0-9_-]{16,96}] *)

  val of_string : string -> t option
  val to_string : t -> string
end

module Slot : sig
  type t
  (** 0..63 *)

  val of_int : int -> t option
  val to_int : t -> int
end

module Generation : sig
  type t
  (** 1..2{^ 53}-1 *)

  val of_int : int -> t option
  val to_int : t -> int
end

module Actor_nonce : sig
  type t
  (** [[0-9a-f]{32}] *)

  val of_string : string -> t option
  val to_string : t -> string
end

type actor = { slot : Slot.t; generation : Generation.t; nonce : Actor_nonce.t }

type ack =
  | Unacknowledged
  | V1 of { id : Ack_id.t; created : Incarnation.t }
  | V2_new of { created : Incarnation.t }
  | V2_resume of { created : Incarnation.t; actor : actor }

type t = private {
  created : Incarnation.t option;  (** [created=]: a conditional attach *)
  pty_size : bool;  (** [pty_size=1]: follow the size another browser owns *)
  ack : ack;
  replay_geometry : bool;  (** [replay_geometry=1] *)
}

type refusal =
  | Invalid_incarnation  (** "Invalid terminal incarnation" *)
  | Websocket_expected  (** "WebSocket expected" *)
  | Invalid_negotiation  (** "Invalid acknowledged input negotiation" *)
  | Invalid_v2_binding  (** "Invalid acknowledged input v2 binding" *)
  | Invalid_ack_incarnation  (** "Invalid acknowledged input incarnation" *)
  | Invalid_v2_actor  (** "Invalid acknowledged input v2 actor" *)
  | Invalid_v1_binding  (** "Invalid acknowledged input binding" *)
  | Conflicting_incarnation  (** "Conflicting terminal incarnation" *)

val refusal_text : refusal -> string
(** The body of the 400 response, as aiohttp's [HTTPBadRequest(text=...)]. *)

val negotiate :
  Term_query.t -> upgrade:('key, _) result -> ('key * t, refusal) result
(** {post the first refusal in [ws_term]'s order: the incarnation, then the
    upgrade ([Error] gives [Websocket_expected]), then acknowledged input, then
    the conflict between the two incarnations.} The upgrade's key is returned
    with the negotiation, so the 101 cannot be built without both. *)

val python_float : string -> float option
(** Python's [float(str)] for ASCII text: surrounding blanks (including
    U+001C..U+001F), a sign, digits with single underscores between them, a
    fraction, an exponent, or [inf], [infinity], [nan] in any case. Non-ASCII
    digits and blanks, which Python also reads, are refused. *)
