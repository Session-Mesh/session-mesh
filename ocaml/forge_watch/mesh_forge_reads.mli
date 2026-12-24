(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type target
type object_kind = Request | Issue | Pipeline

val github : ?object_kind:object_kind -> host:string -> owner:string -> repo:string -> int -> target option
val gitlab : ?object_kind:object_kind -> host:string -> project:string -> int -> target option
(** The host and repository are selected from host configuration. These
    constructors support HTTPS, including named self-hosted forges. *)

val display : target -> string * string
(** Repository and number, and canonical HTTPS web URL. *)

val parts : target -> string * string * int
(** Host, repository ([owner/repo], or the GitLab project path) and number. *)

type kind = Comment | Transition of string
type event = { stream : string; id : string; at : Ptime.t; kind : kind; url : string }
type snapshot = {
  state : string;
  title : string option;
  events : event list;
  signals : Mesh_forge_signals.t;
}
type error = Failed_read | Incomplete_read | Invalid_response

type executor =
  meth:string -> url:string -> headers:(string * string) list ->
  body:string option -> (string, string) result

val github_head : Yojson.Safe.t -> string option
(** The validated head SHA of a GitHub pull request detail response. *)

val read : ?optional_execute:executor -> target -> token:string -> executor -> (snapshot, error) result
(** Fetch a snapshot and all selected event streams, or fail the entire poll.
    Optional signal streams are omitted when unavailable. The host supplies
    scoped, bounded HTTP executors. *)
