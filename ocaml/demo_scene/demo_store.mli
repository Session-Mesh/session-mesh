(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The demo store: compare-and-swap histories of the single scene and of the
    named demos of one live session incarnation, over a backend that holds the
    two files under one lock. It is [get], [replace], [revisions],
    [list_demos], [create_demo], [get_demo], [update_demo], [demo_revisions],
    [restore_demo], [archives] and [delete_archive] of [demo_scene.py], with
    the checks in the order the Python module made them, as a functor so that
    the private-file backend and a test double share the rules.

    Callers pass what the request said (a demo id, a revision, a scene) as
    claims; each operation checks it where the Python module did. A write is
    reachable only through {!Revision.advance}: a scene whose version is not
    the stored latest never gets a successor revision ({!Conflict}). *)

open Board_ids
open Demo_state

type conflict =
  | Version  (** The version the writer saw is not the current one. *)
  | New_demo_not_zero  (** "A new demo starts at revision zero". *)
  | Session_active  (** "Session still active". *)
  | Archive_changed  (** "Archive missing or revision changed". *)
  | Catalog_changed  (** "Catalog missing or changed". *)

type invalid = Scene of Demo_scene.error | Revision | Demo_id | Identity

type error =
  | Not_live  (** "Demo session missing" (404). *)
  | Demo_not_found  (** "Demo missing" (404). *)
  | Invalid of invalid  (** 400. *)
  | Conflict of conflict  (** 409. *)
  | Capacity  (** "Demo capacity reached" (507). *)
  | Storage of storage_failure  (** 503. *)

val error_message : error -> string
(** [str(exc)] of the Python exception: empty for a plain version conflict. *)

module Submitted = Demo_scene.Submitted

(** A demo of the live session: the single scene, or a named one. *)
type selector = Legacy | Named of Demo_id.t

val selector_of_string : string -> (selector, invalid) result
(** ["legacy"] or a valid demo id. *)

type row = { id : selector; title : string; version : Revision.t }
type summary = { format : Demo_scene.format; current : Revision.t; versions : Revision.t list }
type created = { id : Demo_id.t; scene : Demo_scene.t }

module Digest : sig
  type t
  (** The 64 hexadecimal characters of the digest of a catalog's heads, which
      a maintenance caller passes back to prove it saw them. *)

  val of_string : string -> t option
  val to_string : t -> string
end

type archive = {
  name : Name.t;
  created : Created.t;
  current : Revision.t;
  revisions : int;
  catalog : (int * Digest.t) option;  (** The number of named demos and the digest of their heads. *)
}

(** The files, under the lock. *)
module type BACKEND = sig
  type t
  type tx
  (** Valid inside {!locked} only; using it afterwards is a storage error. *)

  type read = Absent | Text of string | Too_big | Unreadable | Not_private

  val locked : t -> (tx -> 'a) -> ('a, storage_failure) result
  (** Take the exclusive lock (after checking that the directory and the lock
      file are private), run the function once, release. Only {!Not_private}
      and {!Unavailable} come from here. *)

  val read : tx -> file -> read
  val write : tx -> file -> string -> (unit, unit) result
  (** Atomic replacement of the file by the text. *)
end

module Make (B : BACKEND) : sig
  val get : B.t -> Board_state.Live.t -> Name.t -> version:int option -> (Demo_scene.t option, error) result
  (** The latest revision or the one of the given version; the empty scene when
      none was ever stored. [Ok None]: no such version. *)

  val revisions : B.t -> Board_state.Live.t -> Name.t -> (summary, error) result
  val replace : B.t -> Board_state.Live.t -> Name.t -> Submitted.t -> (Demo_scene.t, error) result
  val list_demos : B.t -> Board_state.Live.t -> Name.t -> (row list, error) result

  val create_demo :
    B.t -> new_id:(unit -> Demo_id.t) -> Board_state.Live.t -> Name.t -> Submitted.t -> (created, error) result
  (** [new_id] gives a fresh id (a random UUID's hexadecimal form); it is
      called again while the id is already a demo of the session. *)

  val get_demo :
    B.t -> Board_state.Live.t -> Name.t -> demo_id:string -> version:int option -> (Demo_scene.t option, error) result

  val update_demo : B.t -> Board_state.Live.t -> Name.t -> demo_id:string -> Submitted.t -> (Demo_scene.t, error) result
  val demo_revisions : B.t -> Board_state.Live.t -> Name.t -> demo_id:string -> (Demo_id.t * summary, error) result

  val restore_demo :
    B.t -> Board_state.Live.t -> Name.t -> demo_id:string -> version:Yojson.Safe.t -> expected_version:Yojson.Safe.t ->
    (Demo_scene.t, error) result
  (** [version] and [expected_version] are the request's JSON values: each must
      be an integer from 1 to 2{^53} - 1. *)

  val archives : B.t -> (archive list, error) result
  (** Metadata only, sorted by name then creation time. *)

  val delete_archive :
    B.t -> Board_state.Live.t -> name:Name.t -> created:Created.t -> expected_current:Revision.t ->
    expected_catalog:Digest.t option -> ([ `Catalog | `Legacy ], error) result
  (** Removes one inactive incarnation: its catalog first, then, by a second
      call, its single scene. *)
end
