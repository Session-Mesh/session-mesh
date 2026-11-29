(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A validated Excalidraw document. Only {!of_json} builds one, so a value of
    this type has the exact root shape, JSON values only within the shape
    budget (at most 1000 elements, depth 64, 10000 nodes, 1 MiB compact), no
    image element and no file. *)

type t

type error = Malformed | Too_large

val of_json : Yojson.Safe.t -> (t, error) result
val to_json : t -> Yojson.Safe.t
val empty : t

val revision : t -> Board_ids.Revision.t
val with_revision : t -> Board_ids.Revision.next -> t
(** The document under the revision that {!Board_ids.Revision.advance} gave
    its writer: the only way a document changes revision. *)
val element_count : t -> int

module Diff : sig
  type t =
    | Unavailable  (** Ambiguous or identical structure: nothing is guessed. *)
    | Available of { added : int; removed : int; modified : int }
end

val diff : t -> t -> Diff.t
(** Structural counts by element identity and element version, never element
    data. *)
