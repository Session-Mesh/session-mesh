(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What the routes around the store do ([_demo_catalog_call],
    [_demo_scene_get], [_read_demo_restore_body] and [_demo_json_response] of
    [server.py]): the check that the session incarnation is the same before
    and after an operation, the status and text of each error, the small
    request bodies and the JSON of each answer. No server, no request, no
    session list of its own: the list is a function the caller supplies. *)

open Board_ids

type failure =
  | Session_replaced  (** The name is no longer this incarnation: 409 "Demo session replaced". *)
  | Revision_unavailable  (** No such revision: 404 "Demo revision unavailable". *)
  | Failed of Demo_store.error

val live_of_rows : Yojson.Safe.t list -> Board_state.Live.t
(** [_live(sessions)]: the rows that are an object with a string [name] and a
    finite number (not a boolean) [created]; the others are ignored, a name
    listed twice keeps its last row. *)

val guarded :
  list_sessions:(unit -> Board_state.Live.t) -> name:Name.t -> expected:Created.t option ->
  (Board_state.Live.t -> ('a, Demo_store.error) result) -> ('a, failure) result
(** Lists the sessions, requires [name] to be the incarnation [expected] (when
    given), runs the operation on that list and, if it succeeded, lists again:
    the name must still designate the incarnation the first list showed (and
    [expected]). A failed operation is not followed by the second list. *)

val optional : ('a option, failure) result -> ('a, failure) result
(** [None] is {!Revision_unavailable}. *)

val status : failure -> int * string
(** The HTTP status and text. *)

(** The body of [POST .../restore]: at most 256 bytes, exactly [demo_id],
    [version] and [expected_version], [demo_id] a string. The two revisions
    stay unchecked JSON: the store checks them after the session. *)
module Restore : sig
  type t = { demo_id : string; version : Yojson.Safe.t; expected_version : Yojson.Safe.t }

  val limit : int
  val of_body : string -> (t, [ `Too_large | `Invalid ]) result
  (** [`Invalid]: 400 "Invalid demo restore"; [`Too_large]: 413. *)
end

(** The body of [POST .../open]: at most 128 bytes, exactly [demo_id], a
    string. *)
module Open_named : sig
  val limit : int
  val of_body : string -> (string, [ `Too_large | `Invalid ]) result
  (** [`Invalid]: 400 "Invalid demo ID". *)
end

(** The JSON of the answers. *)
module Response : sig
  val scene : Demo_scene.t -> Yojson.Safe.t
  val summary : Demo_store.summary -> Yojson.Safe.t
  val named_summary : Demo_state.Demo_id.t -> Demo_store.summary -> Yojson.Safe.t
  val rows : Demo_store.row list -> Yojson.Safe.t
  val created : Demo_store.created -> Yojson.Safe.t
  val archive : Demo_store.archive -> Yojson.Safe.t

  val headers : Demo_scene.format -> (string * string) list
  (** [_demo_json_response] for a JSON object whose [format] is the given one
      (a scene, or the summary of a named demo): [Cache-Control: no-store],
      and the frame sandbox for the formats that Python names. *)
end
