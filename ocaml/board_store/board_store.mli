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

(** What a backend loads. The state of the stored file is a phantom index:
    {!Needs_upgrade} must be written back whatever the operation did, and
    {!Reset} records that an unreadable file was moved aside. *)
type current
type needs_upgrade
type reset

type _ loaded =
  | Current : Board_state.t -> current loaded
  | Needs_upgrade : Board_state.t -> needs_upgrade loaded
  | Reset : reset loaded

type any_loaded = Loaded : _ loaded -> any_loaded

module type BACKEND = sig
  type t
  type _ lock
  (** Proof that the store's exclusive lock is held. Its parameter is bound by
      {!with_lock}, so a lock cannot outlive the call that took it. *)

  type 'a scope = { run : 'l. 'l lock -> 'a }

  val with_lock : t -> 'a scope -> ('a, storage_error) result
  val load : _ lock -> (any_loaded, storage_error) result
  (** Reads the store; an unreadable one is moved aside first ({!Reset}). *)

  val save : _ lock -> Board_state.t -> (unit, storage_error) result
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
