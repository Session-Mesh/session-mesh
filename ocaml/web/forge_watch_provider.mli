(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Forge watch requests: the pull or merge request a URL names, its
    canonical form, and the credential file of its host. *)

val target : Uri.t -> Mesh_forge_reads.target option
(** A GitHub [/owner/repo/pull/N] or GitLab [/…/-/merge_requests/N] HTTPS URL
    without userinfo, port, query or fragment. *)

val dns_host : string -> string option
(** The lowercased host when it is a DNS name (no IP literal, no port, no
    empty label); [None] otherwise. *)

type request = {
  binding : string;  (** [https://<host><path>]: keys the request, grant and watch *)
  host : string;  (** selects the credential [tokens/<host>] *)
  target : Mesh_forge_reads.target;
}

val canonical : string -> request option
(** The canonical form of a request URL: host lowercased and validated by
    {!dns_host}, one trailing [/] removed, nothing else rewritten. [None] when
    there is none. *)

val binding : request -> Mesh_forge_watch_api.account option -> string
(** Internal scope key. A default selection keeps the canonical URL unchanged. *)

val selection : string -> (request * Mesh_forge_watch_api.account option) option
(** Decode a canonical internal scope key. *)

val token_dir : tokens_dir:string -> Mesh_forge_watch_api.account option -> string
val token_path : tokens_dir:string -> account:Mesh_forge_watch_api.account option -> string -> string

val poll :
  ?optional_execute:Mesh_forge_reads.executor ->
  Mesh_forge_reads.target ->
  token:string ->
  Mesh_forge_reads.executor ->
  (string * string option * Mesh_watch_store.occurrence list * Mesh_forge_signals.t, unit) result
(** One complete read yielding state, title, notice occurrences and any
    available change signals. *)
