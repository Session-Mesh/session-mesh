(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The stored boards, as a typed value. *)

open Board_ids

type snapshot = { document : Board_document.t; provenance : Provenance.t; at : Instant.t }

module History : sig
  type t
  (** At most {!limit} snapshots, oldest first: pushing past the bound drops
      the oldest, and no other way builds one. *)

  val limit : int
  val empty : t
  val push : t -> snapshot -> t
  val of_list : snapshot list -> t option
  val to_list : t -> snapshot list
  val last : t -> snapshot option
end

type entry = { created : Created.t; document : Board_document.t; history : History.t; provenance : Provenance.t }

type t
(** Boards by name, in insertion order, one entry per name. *)

val empty : t
val find : t -> Name.t -> entry option
val set : t -> Name.t -> entry -> t
val remove : t -> Name.t -> t
val of_boards : (Name.t * entry) list -> t
(** Later duplicates of a name replace earlier ones. *)

val to_boards : t -> (Name.t * entry) list

module Identity : sig
  type t = { name : Name.t; created : Created.t }
  (** A named incarnation, as claimed by a caller. *)
end

module Live : sig
  type state := t
  type t
  (** The sessions the ptyhost lists now. *)

  type member
  (** A board identity that is live. Only {!resolve} builds one, so an
      operation that takes a member cannot touch a board of a name that is not
      a current session. *)

  val of_sessions : Identity.t list -> t
  val resolve : t -> Name.t -> member option
  val identity : member -> Identity.t

  val entry : state -> member -> entry option
  (** The stored entry, if it is for this very incarnation. *)
end
