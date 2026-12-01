(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [RECOGNIZED_AGENTS]: the two agents whose resources are observed. *)

type t = Claude | Codex

val of_string : string -> t option
val to_string : t -> string
val of_json : Yojson.Safe.t -> t option
(** [`String "claude"] or [`String "codex"]. *)

val equal : t -> t -> bool
