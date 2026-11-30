(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Owner-only public Roster pages, scoped by fresh native project settings:
    the port of [projectartifacts.py] (request check, scope, board and
    pipeline selectors, artifact discovery, the reply).

    {b pre} a {!query} is built only by {!query_of_json}: its fields are
    checked, none comes from the caller as a path, an executable or a scope.
    {b post} a read publishes an artifact only when the native source settings
    read before and after the producer run are equal, the board version did not
    change, and the producer's envelope carries the schema and the source digest
    of the configured root and task. Producer stderr never reaches a reply.
    {b violators} a symbolic link or a regular file on the path of a root, a
    mission that the board view does not list, a producer envelope for another
    source: refusals, never an artifact. *)

type json = Pyjson.json

val request_bytes : int
(** 24576: the request body limit. *)

val reply_bytes : int
(** 2 MiB and 4096: the reply limit, beyond which the artifact is dropped. *)

val schema : json
(** The artifact observation schema the producer must answer with. *)

(** {1 The request} *)

type request =
  | Listing of { cursor : Project_native.Token.t option }
  | Reading of { reference : Project_native.Token.t; cursor : Project_native.Token.t option }

type query = {
  context : Project_native.context;
  mission : Project_native.Identifier.t option;  (** [roadmap_task_id]. *)
  request : request;
}

type query_error = Fields | Identity | Boot | Revision | Kind | Mission | Token | Reference

val query_of_json : json -> (query, query_error) result
(** [query(value)]: the exact key set, identifiers, boot, revision, kind, the
    mission and the bounded tokens; a [ref] exactly for a read. *)

(** {1 Roots} *)

module Source_root : sig
  type t = private string

  val of_string : string -> (t, Refusal.t) result
  (** [safe_root]: an absolute path without NUL or [..], normalised as
      [pathlib] does, each of whose ancestors and itself is a real directory
      ([lstat], so a symbolic link is refused). [Unsafe_source] for a bad
      shape or a non-directory, [Source_unavailable] when a [lstat] fails. *)

  val child : t -> string list -> (t, Refusal.t) result
  (** The root of [Path(root) / names...], checked the same way. *)
end

val producer_source : Source_root.t -> Project_native.Slug.t option -> json
(** The source identity of an envelope: the SHA-256 of the JSON wire
    [["artifact-source/v1", root, "task", task]], the scope and the task. *)

(** {1 The reader} *)

type t

val create :
  host:Project_native.host ->
  cli:Cli_runner.t ->
  getenv:(string -> string option) ->
  clock:_ Eio.Time.clock ->
  ?deadline:float ->
  unit ->
  t
(** [deadline] defaults to 30 seconds. At most two reads run at a time. *)

type outcome =
  | Artifact of json
  | Refused of Refusal.t
  | Http_error of Project_native.host_error
      (** The PTY host failed: the route answers that HTTP error. *)

val request : t -> query -> disconnected:(unit -> bool) option -> outcome
(** [Reader.request]: at most two reads at once ([Busy] beyond), the deadline,
    and the client's disconnection polled every 50 ms; a producer process is
    killed with its group when the read is abandoned. A node of the wrong type
    in a host or producer reply is [Failed Reader_invalid]. *)

val reply : query -> outcome -> json
(** The reply object, fields in Python's order. *)

(** {1 The route} *)

type http_reply = { status : int; content_type : string; cache_control : string option; body : string }

val handle : t -> body:string -> disconnected:(unit -> bool) option -> http_reply
(** [handle(request)]: a body over {!request_bytes} is 413, anything that is
    not one valid query (duplicate fields included) is 400 [Invalid project
    request]; otherwise the reply, capped by {!reply_bytes} to a
    [result-capacity] failure. *)

val source_id_of_text : string -> string option -> string
(** The digest of {!producer_source} for any text (for the vectors). *)
