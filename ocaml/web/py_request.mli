(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What [server.py]'s handlers read from an aiohttp request, for the native
    routes of groups G4 and G7a: the query ([request.query]), a [float()] of
    text and a first header value. *)

type json = Yojson.Safe.t

(** {1 The query} *)

type query
(** [request.query]: yarl's pairs, in order, repeated keys kept. *)

val query : Http.Request.t -> query
(** {b post} the pieces of the target's query split on ['&'], empty pieces
    dropped, each split at its first ['='] (none: an empty value), ['+'] read as
    a space, [%XX] escapes decoded and the result decoded as UTF-8 with U+FFFD
    for an invalid sequence, as yarl 1.x reads it. *)

val query_empty : query -> bool
(** [not request.query]. *)

val query_keys : query -> string list
(** [list(request.query)]: every key, repeated as often as it appears. *)

val query_get : query -> string -> string option
(** [request.query[key]]: the first value. *)

(** {1 Values} *)

val py_float : string -> float option
(** [float(text)] for ASCII text: surrounding white space, a sign, digits with
    single underscores between them, a fraction, an exponent,
    [inf]/[infinity]/[nan] in any case. [None] where [float()] raises
    [ValueError]. Non-ASCII digits and white space are refused (stricter). *)

val number_equal : json -> float -> bool
(** Python's [==] between a decoded JSON number and a float; false for any other
    value. *)

val finite_number : json -> bool
(** [_finite_number]: an int or a finite float, not a boolean. *)

val header_first : Http.Request.t -> string -> string option
(** [request.headers.get(name)]: the first value. *)

val no_store_json : json -> Json_api.reply
(** [web.json_response(value, headers={"Cache-Control": "no-store"})]. *)

val bare_status : int -> Json_api.reply
(** [web.HTTPException()] without text: ["<code>: <reason>"]. *)
