(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The PTY host attachment of a terminal WebSocket, [ptyhost.attach_info] and
    the part of [ws_term] between the attach reply and the first relayed byte:
    the request, the reply, and the binding that decides what the relay may
    forward. *)

(** What is attached: a session name of [server.py]'s [NAME_RE]
    ([[A-Za-z0-9_-]{1,48}]) and the browser's geometry, already clamped to
    2..1000 ([_int_param]). *)
module Target : sig
  type t

  val make :
    name:string ->
    rows:int ->
    cols:int ->
    (t, [ `Invalid_name | `Invalid_geometry ]) result

  val name : t -> string
  val rows : t -> int
  val cols : t -> int
end

val needs_listing : Term_negotiation.t -> bool
(** A conditional attach that asks for size watching first asks the host's
    [list] whether this exact incarnation supports conditional input. *)

val listing_request : string
(** [{"op": "list"}] *)

val conditional_input_supported :
  Target.t -> Term_negotiation.Incarnation.t -> string -> bool
(** [ptyhost.conditional_input_supported] on the [list] reply's payload: exactly
    one row of this name, with a numeric [created] equal to the incarnation and
    the [conditional_input_v1] capability. Anything else, including a payload
    that does not decode, is [false]. *)

val request : Target.t -> watch:bool -> Term_negotiation.t -> string
(** The [C] payload: [attach] with the geometry, or [attach_if] with the
    incarnation and no geometry; [size: "claim"] when the browser follows the
    size ([pty_size]) and, for [attach_if], [watch] holds; the acknowledged
    input binding of the negotiated version. *)

type reply
(** An accepted attach reply: a [C] frame holding an object with [ok] true and
    no [outcome]. *)

val reply : Mesh_wire.frame -> (reply, [ `Refused ]) result

type input =
  | Raw  (** no acknowledged input: browser bytes go as [D] *)
  | V1 of {
      id : Term_negotiation.Ack_id.t;
      created : Term_negotiation.Incarnation.t;
      acknowledged : bool;
          (** the host confirmed this exact binding; when false the browser is
              told and its input is refused, never sent unacknowledged *)
    }
  | V2 of {
      created : Term_negotiation.Incarnation.t;
      actor : Term_negotiation.actor;  (** the slot the host bound *)
    }

type binding = private {
  name : string;
  created : Term_negotiation.Incarnation.t option;
  pty_size : bool;
  verified : bool;
      (** a conditional attach confirmed by this exact host stream *)
  limited : bool;  (** a conditional attach that was not *)
  human_input_lease : bool;
  input : input;
  replay_geometry : (Yojson.Safe.t * Yojson.Safe.t) option;
      (** the host's [replay_geometry] rows and cols, passed on as they are *)
}

val resolve :
  Target.t ->
  watch:bool ->
  Term_negotiation.t ->
  reply ->
  (binding, [ `V2_refused ]) result
(** {post [Error `V2_refused] (a 404) when v2 was asked and the host did not
    advertise it, or bound another incarnation, or (resume) another actor.} *)

val preamble : binding -> string list
(** The text messages sent after the 101, before any host frame:
    [input_capability], then [bound] or [limited], then [g]. *)
