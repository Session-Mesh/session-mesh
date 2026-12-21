(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Two routes of group G3 answered by the front, which hold no state of
    [server.py] ([Owner] routes: the handlers take the [Auth.owner] proof):

    - [POST /api/upload] ([api_upload]): the [name] query parameter (yarl's
      reading: the first one, ['+'] a space, escapes decoded, invalid UTF-8 read
      as U+FFFD), the body read whole up to 200 MiB (413 on a declared length
      over it, before any read), 400 ["Empty file"], then {!Upload_store.store}
      in a system thread; [{"path": ...}].
    - [POST /api/external-open] ([external.api_external_open]): the body read as
      [request.json()] (1 MiB, 413 over it; 400 ["Invalid JSON body"]),
      {!External_url.of_json} (400 ["Absolute http(s) URL expected"]), the
      opener (503 ["No system browser available"]), started with the server's
      standard input and environment, output to [/dev/null], not waited for (503
      ["Could not launch the system browser"] when it cannot start);
      [{"ok": true}].

    {b Differences.} A chunked upload body over 200 MiB is refused by the
    front's HTTP layer with its own 413 text (["Request Entity Too Large"])
    where aiohttp writes ["Maximum request body size 209715200 exceeded."]; a
    declared length over it gets aiohttp's text on both. A lone surrogate
    escaped in the JSON body is read as U+FFFD by the shared decoder: the opener
    receives U+FFFD where Python's [os.fsencode] fails (a 500). *)

type t

val create :
  sw:Eio.Switch.t ->
  mgr:_ Eio_unix.Process.mgr ->
  getenv:(string -> string option) ->
  cache_dir:string ->
  now:(unit -> float) ->
  log:(string -> unit) ->
  t
(** [sw]: the switch the openers are waited for under (reaped, never killed by
    the route). [now]: the wall clock; the day directory is the local date of
    [now ()]. *)

val local_day : float -> string
val upload_max : int
(** 200 MiB ([UPLOAD_MAX]). *)

val query_value : string option -> string -> string option
(** [query_value query key]: [request.query.get(key)] on the raw query. *)

val routes : t -> Route_handler.native list
(** [POST /api/upload], then [POST /api/external-open]. *)
