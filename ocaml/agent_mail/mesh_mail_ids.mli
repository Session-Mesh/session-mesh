(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Validated values of the agent mailbox. Each type has one smart constructor
    that implements the check of [agentmail.py]; a value of the type has passed
    it, so a function that takes one never re-checks. *)

(** 32 lower-case hexadecimal digits ([ID_RE]): message, conversation, consent,
    policy and notification identifiers. *)
module Hex32 : sig
  type t

  val of_string : string -> t option
  val to_string : t -> string
  val equal : t -> t -> bool
  val compare : t -> t -> int

  val random : unit -> t
  (** 16 bytes of [/dev/urandom], in hex: a fresh identifier no caller can
      guess. Raises [Sys_error] or [End_of_file] when the device is
      unreadable. *)
end

(** A mesh session name, [[A-Za-z0-9_-]{1,48}] ([NAME_RE]). *)
module Name : sig
  type t

  val of_string : string -> t option
  val to_string : t -> string
  val equal : t -> t -> bool
end

(** A finite JSON number, the creation time of an incarnation or message. An
    integer stays an integer when written back, as in Python; [1] and [1.0] are
    equal. NaN, the infinities and integers beyond the native range are not
    stamps. *)
module Stamp : sig
  type t

  val of_float : float -> t option
  val of_json : Yojson.Safe.t -> t option
  val to_json : t -> Yojson.Safe.t
  val to_float : t -> float
  val equal : t -> t -> bool
  val compare : t -> t -> int
end

(** A session incarnation: name plus creation time, with its agent kind. Two
    incarnations are equal only when the three fields are. *)
module Identity : sig
  type t = private { name : Name.t; created : Stamp.t; agent : string }

  val make : name:Name.t -> created:Stamp.t -> agent:string -> t option
  (** [None] for an empty [agent]. *)

  val of_json : Yojson.Safe.t -> t option
  (** Exactly the keys [id], [created], [agent] ([_identity]). *)

  val to_json : t -> Yojson.Safe.t
  val equal : t -> t -> bool
end

(** Message text: not empty, at most 8192 bytes ([MAX_TEXT_BYTES]). *)
module Text : sig
  type t

  val max_bytes : int
  val of_string : string -> t option
  val to_string : t -> string
end

type kind = Message | Task

val kind_of_string : string -> kind option
val kind_to_string : kind -> string
