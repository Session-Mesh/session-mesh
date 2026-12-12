(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type target

val github : host:string -> owner:string -> repo:string -> int -> target option
val gitlab : host:string -> project:string -> int -> target option
(** The host and repository are selected from host configuration. These
    constructors support HTTPS, including named self-hosted forges. *)

val display : target -> string * string
(** Repository and number, and canonical HTTPS web URL. *)

val parts : target -> string * string * int
(** Host, repository ([owner/repo], or the GitLab project path) and number. *)

type kind = Comment | Transition of string
type event = { stream : string; id : string; at : Ptime.t; kind : kind; url : string }
type snapshot = { state : string; title : string option; events : event list }
type error = Failed_read | Incomplete_read | Invalid_response

type executor =
  meth:string -> url:string -> headers:(string * string) list ->
  body:string option -> (string, string) result

val read : target -> token:string -> executor -> (snapshot, error) result
(** Fetch a snapshot and all selected event streams, or fail the entire poll.
    The host supplies a scoped, bounded HTTP executor. *)
