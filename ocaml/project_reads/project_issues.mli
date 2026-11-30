(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Explicit owner reads of configured issue sources, never a mutation: the
    port of [projectissues.py].

    {b pre} a {!query} is built only by {!query_of_json}: browser input chooses
    a page from 1 to 20 and nothing else.
    {b post} the program run is [gh] or [glab] found on the [PATH], with
    [api --hostname <host> --method GET <endpoint>], the host pinned to
    [github.com] or [gitlab.com] from the owner-configured source URL; issue
    text is stripped of control characters and bounded; the native source is
    read again after the provider answered and a change makes the read stale.
    {b violators} a source URL with another scheme, host, user, query or
    fragment, or a path with a segment outside [[A-Za-z0-9_.-]{1,100}]. *)

type json = Pyjson.json

val max_bytes : int
(** 2 MiB: the reply limit. *)

(** {1 The request} *)

module Page : sig
  type t = private int

  val of_json : json -> t option
  (** An integer from 1 to 20 (a boolean is not one). *)
end

type query = { context : Project_native.context; page : Page.t }
type query_error = Fields | Identity | Boot | Revision | Page

val query_of_json : json -> (query, query_error) result
(** The exact key set: the five context fields and [page]. *)

(** {1 The source} *)

type provider = Github | Gitlab

module Repository : sig
  type t = private { provider : provider; host : string; path : string }

  val of_source : json -> (t, Refusal.t) result
  (** [repository(source)]: the kind, the pinned host, [https] only, no
      query or fragment, the segments of the path.
      @raise Pyjson.Shape when [source] is not an object or its [url] is not a
      string, and for a host with unbalanced brackets (Python's
      [ValueError]). *)

  val equal : t -> t -> bool
end

val split_url : string -> string * string * string * string * string
(** [urllib.parse.urlsplit]: scheme, netloc, path, query, fragment.
    @raise Pyjson.Shape on unbalanced brackets in the netloc. *)

(** {1 One issue} *)

type column = Todo | Done | Cancelled | Unknown_column

type issue = private {
  number : int;
  identity : json;  (** [null], or the exact native ids. *)
  title : string;
  state : string;
  column : column;
  labels : json list;
  assignees : string list;
  description : string option;
  description_truncated : bool;
  updated_at : string;
  url : string;
}

val text : json -> int -> string
(** [text(value, limit)]: the printable characters and [\n \r \t] of a
    string, cut to [limit] code points. @raise Pyjson.Shape for a
    non-string. *)

val issue_of_row : provider -> Repository.t -> json -> issue option
(** [issue(row, kind, repo)]; [None] where Python raises, which the page
    reports as [partial]. *)

val issue_to_json : issue -> json

(** {1 The reader} *)

type t

val create :
  host:Project_native.host ->
  cli:Cli_runner.t ->
  getenv:(string -> string option) ->
  clock:_ Eio.Time.clock ->
  now:(unit -> float) ->
  ?deadline:float ->
  unit ->
  t
(** [deadline] defaults to 20 seconds; [now] is the wall clock for
    [observed_at]. At most two reads run at a time. *)

type outcome = Issues of json | Refused of Refusal.t | Http_error of Project_native.host_error

val request : t -> query -> disconnected:(unit -> bool) option -> outcome
val reply : query -> outcome -> json

type http_reply = { status : int; content_type : string; cache_control : string option; body : string }

val handle : t -> body:string -> disconnected:(unit -> bool) option -> http_reply
(** The route: 8192 bytes at most (413), one valid query (400, duplicate
    fields included), the reply capped at {!max_bytes}. *)

val iso_utc : float -> string
(** [datetime.isoformat()] of a UTC instant: microseconds when not zero,
    [+00:00]. *)
