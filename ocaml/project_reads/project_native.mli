(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The identifiers and the native context of the project read requests.

    Each type is built only by its checking function, so a value of the type
    is one that Python's [re.fullmatch] accepted: a caller cannot supply an
    unchecked string where a boot id, a revision or an identifier is needed. *)

type json = Pyjson.json

module Identifier : sig
  type t = private string

  val of_string : string -> t option
  (** [[A-Za-z0-9_-]{1,80}]. *)

  val of_json : json -> t option
end

module Boot : sig
  type t = private string

  val of_json : json -> t option
  (** 64 lower-case hexadecimal digits. *)
end

module Revision : sig
  type t = private string

  val of_json : json -> t option
  (** [cfg1_] and 64 lower-case hexadecimal digits. *)
end

module Slug : sig
  type t = private string

  val of_string : string -> t option
  (** [[a-z0-9]+(-[a-z0-9]+)*]: a Roster task name. *)
end

module Token : sig
  type t = private string

  val of_json : max:int -> json -> t option
  (** [[A-Za-z0-9_-]{1,max}]: an artifact reference (4096) or cursor (8192). *)
end

type context = {
  boot : Boot.t;
  machine_id : Identifier.t;
  project_id : Identifier.t;
  source_id : Identifier.t;
  revision : Revision.t;
}

val context_of_object : json -> context option
(** The five context fields of a decoded request object, each checked. *)

val context_fields : context -> (string * json) list
(** [boot], [machine_id], [project_id], [source_id], [revision], in the
    order of [projectartifacts.CONTEXT]. *)

type host_error = { http_status : int; text : string }
(** What [server.host] raises when the PTY host fails (an aiohttp HTTP error):
    it is not a reader refusal, and propagates as that HTTP response. *)

type host = json -> (json, host_error) result
(** The native project host: one request, one reply. The test double is any
    function of this type. *)

exception Refuse of Refusal.t
(** Internal control flow of the readers ([raise Refusal(...)] in Python),
    always caught at the reader's boundary and returned as a typed value. *)

exception Http_failure of host_error

val settings : host -> context -> json -> json
(** [Reader.settings]: the native [project_read] for one settings target,
    checked against the request's context. Returns [observation_settings].
    @raise Refuse with [Native_unavailable], [Native_refused] or
    [Context_changed].
    @raise Http_failure when the host fails.
    @raise Pyjson.Shape. *)
