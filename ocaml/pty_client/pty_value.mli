(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The values a PTY host request carries and a reply returns, typed once.

    A session is named by a {!Name.t} and its incarnation by a {!Created.t};
    payloads that are open JSON in the Python client ([meta], [env] values,
    the [processes], [update] and [notes] bodies) are {!Json.t}: carried, never
    interpreted here. *)

(** A session name as the client sends it. {b invariant} valid UTF-8 (so that
    it has a JSON form). The host applies its own policy (non-empty, no NUL)
    and refuses with ["invalid request"]: that refusal is the host's, as with
    [ptyhost.py], which checks nothing. *)
module Name : sig
  type t

  val of_string : string -> t option
  (** [None] for text that is not UTF-8. *)

  val to_string : t -> string
  val equal : t -> t -> bool
end

(** A session's incarnation ([created]), the number the host wrote in a
    listing. {b invariant} a finite JSON number, kept as it was decoded
    ([`Int] or [`Float]) so that it is written back exactly as [json.dumps]
    writes the float Python read: the host compares it with float equality. *)
module Created : sig
  type t

  val of_json : Yojson.Safe.t -> t option
  (** [Some] for a finite number that is not a boolean (Python's
      [_finite_number]); [None] otherwise. *)

  val of_float : float -> t option
  (** [None] for a non-finite float. *)

  val to_json : t -> Yojson.Safe.t
  val to_float : t -> float

  val equal : t -> t -> bool
  (** Python's [==] on the two numbers. *)
end

(** Open JSON: a value the Python client passes through without reading it. *)
module Json : sig
  type t

  val of_yojson : Yojson.Safe.t -> t
  val to_yojson : t -> Yojson.Safe.t

  type obj
  (** {b invariant} a JSON object. *)

  val obj : (string * Yojson.Safe.t) list -> obj
  val obj_of_yojson : Yojson.Safe.t -> obj option
  val obj_to_yojson : obj -> Yojson.Safe.t
end

val truthy : Yojson.Safe.t -> bool
(** Python's [bool()] of a decoded JSON value. *)

val member : string -> Yojson.Safe.t -> Yojson.Safe.t option
(** [reply.get(key)] when the value is an object (the decoder already kept
    the last of a repeated key); [None] for a missing key or another value. *)

val supports : Yojson.Safe.t -> string -> bool
(** [ptyhost.supports]: the value's [pty_capabilities] is a list of strings
    without a duplicate that holds the capability. *)
