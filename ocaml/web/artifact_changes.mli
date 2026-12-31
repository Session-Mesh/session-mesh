(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Which session catalogues changed since the server started, for the
    [artifactChanges] field of the owner control socket. A notice carries a
    session incarnation and a revision, never a reference or a link: the page
    reads the catalogue again through its own authorised route. *)

type t

val create : notify:(unit -> unit) -> t
(** [notify] runs after each change is visible in {!to_json}. *)

val session : t -> name:string -> created:float -> unit
(** The catalogue of this exact incarnation may have changed. *)

val all : t -> unit
(** Any catalogue may have changed: a revocation applies to every session. *)

val to_json : t -> Yojson.Safe.t
(** The newest revision of each incarnation, and a row with a null session for
    changes that concern all of them. Bounded: the oldest notices are folded
    into that row. *)
