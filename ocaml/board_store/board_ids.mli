(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Distinct types for the distinct things the board store handles. Each smart
    constructor is the only place its check happens; the representations are
    hidden. *)

module Name : sig
  type t
  (** A session name: valid UTF-8, so it can be written to the store. *)

  val of_string : string -> t option
  val to_string : t -> string
  val equal : t -> t -> bool
end

module Created : sig
  type t
  (** The creation time of a session incarnation: a finite number. A name plus
      this identifies the incarnation, since the ptyhost reuses names. *)

  val of_float : float -> t option
  val to_float : t -> float
  val equal : t -> t -> bool
end

module Instant : sig
  type t
  (** The time of a write: a finite number, distinct from {!Created.t}. *)

  val of_float : float -> t option
  val to_float : t -> float
end

module Revision : sig
  type t
  (** The version of a document: a non-negative integer. There is no
      successor function: the next revision comes only from {!advance}. *)

  val zero : t
  val of_int : int -> t option
  val to_int : t -> int
  val equal : t -> t -> bool

  module Expected : sig
    type revision := t
    type t
    (** The revision a writer saw: the compare-and-swap token. *)

    val of_revision : revision -> t
  end

  val advance : Expected.t -> current:t -> (t, [ `Stale ]) result
  (** The revision after [current], if and only if the writer saw [current]. *)
end

module Writer : sig
  type t = Owner | Mcp_session
  (** Who may write: the browser's owner or an agent's MCP session. *)

  val of_string : string -> t option
end

module Provenance : sig
  type t = Written_by of Writer.t | Legacy_unknown
  (** Who wrote a revision. [Legacy_unknown] marks what cannot be attributed
      (an empty board, a migrated store); no caller can write it. *)

  val to_string : t -> string
  val of_string : string -> t option
end

module Store_path : sig
  type t
  (** An absolute path without NUL or [..] component. *)

  val of_string : string -> t option
  val to_string : t -> string
  val lock_file : t -> string
  val corrupt_copy : t -> int64 -> string
end
