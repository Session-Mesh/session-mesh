(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Session tokens ([Authorization: MeshSession ms1.<name>.<nonce>.<mac>]), as
    [sessiontoken.py] and [sessionauth.authenticate] check them: the MAC first,
    then the PTY host's list, which must still hold a session of that name with
    the nonce the token was minted for and a usable creation time. *)

module Session_name : sig
  type t
  (** [[A-Za-z0-9_-]{1,48}], [NAME_RE]. *)

  val of_string : string -> (t, [> `Invalid_session_name ]) result
  val to_string : t -> string
  val equal : t -> t -> bool
end

module Nonce : sig
  type t
  (** 32 lower-case hexadecimal digits. *)

  val to_string : t -> string
end

type claim
(** A token this mesh minted: its MAC verified. Not yet proof that the session
    lives. *)

val signed : Master_token.t -> string -> claim option
(** [sessiontoken.signed]. *)

val claim_name : claim -> Session_name.t
val claim_nonce : claim -> Nonce.t

module Listed_session : sig
  type t
  (** One entry of the PTY host's [list] reply, as far as authentication reads
      it. Decoding the reply is the caller's: it maps a [meta.nonce] that is not
      an ASCII string to [None], and a [created] that is a boolean, not a number
      or not finite to [None]. *)

  val make : name:string -> nonce:string option -> created:float option -> t
  (** {post} [nonce] is kept only when ASCII and [created] only when finite;
      otherwise [None], which no token matches. *)
end

type live
(** A session the token names, found live in the PTY host's list: built only by
    {!live}, after the MAC check and the liveness check. *)

val live : claim -> Listed_session.t list -> live option
(** [sessionauth.authenticate] after the MAC: the first listed session, in list
    order, whose name is the claim's, whose recorded nonce equals the claim's
    (constant time) and whose creation time is usable. [None] means 401. *)

val live_session : live -> Session_name.t
val live_created : live -> float
val live_nonce : live -> Nonce.t
