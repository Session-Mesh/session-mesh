(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Domain values of the web-server spike. Each type is abstract: its smart
    constructor is the only place its check happens, so a value of the type is a
    proof that the check passed. *)

module Session_name : sig
  type t
  (** [^[A-Za-z0-9_-]{1,48}$], [server.py]'s [NAME_RE]. *)

  val of_string : string -> (t, [> `Invalid_session_name ]) result
  val to_string : t -> string
end

module Master_token : sig
  type t
  (** The owner's token: at least 32 characters, as [MIN_TOKEN_CHARS]. Never
      printed; compared in constant time only. *)

  val of_string : string -> (t, [> `Token_too_short ]) result

  val matches : t -> string -> bool
  (** Constant time for equal lengths; the empty candidate never matches. *)

  val hmac_hex : t -> string -> string
  (** HMAC-SHA256 keyed by the token, lower-case hex. *)

  val to_secret : t -> string
  (** For the session-token verifier only. *)
end

module Cookie_generation : sig
  type t
  (** The cookie generation: a non-negative counter, only ever raised. *)

  val initial : t
  val next : t -> t
  val to_int : t -> int

  val cookie_value : Master_token.t -> t -> string
  (** [cookiegen.cookie_value]. *)
end

module Socket_path : sig
  type t
  (** An absolute path to a Unix socket, at most 107 bytes (sun_path). *)

  val of_string : string -> (t, [> `Not_absolute | `Too_long ]) result
  val to_string : t -> string
end

module Geometry : sig
  type t = private { rows : int; cols : int }
  (** Terminal size clamped to 2..1000, as [_int_param]. *)

  val of_query : rows:string option -> cols:string option -> t
end

module Close_code : sig
  type t =
    | Normal  (** 1000 *)
    | Protocol_error  (** 1002 *)
    | Invalid_payload  (** 1007 *)
    | Policy_logout  (** 1008, reason "logout" *)
    | Message_too_big  (** 1009 *)
    | Restart  (** 1012, reason "restart" *)

  val to_int : t -> int
  val reason : t -> string
end
