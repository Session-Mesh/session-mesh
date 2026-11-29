(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The board store: compare-and-swap, history, restore and structural diffs
    over a backend, as a functor so the real file store and a test double share
    one signature and one set of rules. *)

open Board_ids

type storage_error =
  | Unavailable  (** The store could not be located, locked or read. *)
  | Corrupt_not_preserved  (** An unreadable store could not be moved aside; it is kept, nothing is written. *)
  | Save_failed  (** The replacement could not be written. *)

type error =
  | Conflict  (** The writer's revision is not the current one. *)
  | Revision_unavailable  (** No single retained revision has that number. *)
  | Storage of storage_error

(** What a backend loads. *)
type loaded =
  | Current of Board_state.t
  | Needs_upgrade of Board_state.t  (** An older version: owed a write-back whatever the operation does. *)
  | Reset  (** An unreadable store was moved aside. *)

module Write : sig
  type t
  (** What a transaction writes. Only the store builds one, from what was
      loaded and what the operation produced, adding the write-back owed by
      {!Needs_upgrade}; no operation or backend can build or alter that
      decision (a backend is trusted to carry it out and to report what it
      loaded). *)

  val state : t -> Board_state.t option
end

module type BACKEND = sig
  type t

  val transact : t -> (loaded -> 'a * Write.t) -> ('a, storage_error) result
  (** [transact store f] takes the store's exclusive lock, loads the store
      (moving an unreadable one aside first: {!Reset}), runs [f] once, writes
      [Write.state] if there is one, and releases the lock. A backend has no
      other operation: nothing reads or writes the store outside [f]'s
      transaction, and nothing can write after it. *)
end

type summary = { revision : Revision.t; element_count : int; provenance : Provenance.t }

type change = { before : summary; after : summary; diff : Board_document.Diff.t }

module Make (B : BACKEND) : sig
  val get : B.t -> Board_state.Live.member -> (Board_document.t, error) result

  val replace :
    B.t -> Board_state.Live.member -> document:Board_document.t -> writer:Writer.t -> at:Instant.t ->
    (Board_document.t, error) result
  (** The document carries the revision its writer saw. *)

  val restore :
    B.t -> Board_state.Live.member -> revision:Revision.t -> expected:Revision.Expected.t ->
    writer:Writer.t -> at:Instant.t -> (Board_document.t, error) result

  val transfer : B.t -> from:Board_state.Identity.t -> into:Board_state.Identity.t -> (bool, error) result
  val remove : B.t -> Board_state.Identity.t -> (bool, error) result
  val revisions : B.t -> Board_state.Live.member -> (summary list, error) result
  val revision : B.t -> Board_state.Live.member -> Revision.t -> (summary option, error) result

  val revision_diff :
    B.t -> Board_state.Live.member -> before:Revision.t -> after:Revision.t ->
    (Board_document.Diff.t, error) result

  val latest_change : B.t -> Board_state.Live.member -> (change option, error) result
end
