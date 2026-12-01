(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [/static] ([app.router.add_static("/static", STATIC)]) served by the front:
    aiohttp's [StaticResource] and [FileResponse] (3.14), with the
    [Content-Security-Policy] [static_page_policy] adds to every response under
    [/static/].

    - The name is the decoded path after [/static/], read as [pathlib] reads it
      (empty and ["."] segments dropped); an absolute name gives 404; a name
      whose resolved path ([realpath]) leaves the static directory gives 404; a
      directory gives 403 (["403: Forbidden"]).
    - [FileResponse]: a [.br] then a [.gz] sibling when [Accept-Encoding]
      contains [br] or [gzip] (a substring test, as aiohttp's); [If-Match],
      [If-Unmodified-Since] (412), [If-None-Match], [If-Modified-Since] (304),
      [If-Range], one byte range [bytes=a-b], [bytes=a-], [bytes=-n] (206, or
      416 with [Content-Range: bytes */size]); [ETag] from [st_mtime_ns] and the
      size, [Last-Modified] at the next whole second; the type from Python's
      table ({!Mime_table}). A missing file: 404, a file that is not regular or
      not readable: 403, both with an empty chunked body of type
      [application/octet-stream], as aiohttp's.

    Only runtime-checked: dates are read in the three HTTP forms (IMF-fixdate,
    RFC 850, asctime); another spelling that Python's [parsedate] would read is
    taken as absent. A range spelled with non-ASCII digits is refused (416),
    where Python's [\d] would read it. The body is read in pieces of 64 KiB and
    each is flushed before the next is read. *)

val content_type : string -> string
(** [CONTENT_TYPES.guess_file_type(path)[0] or "application/octet-stream"]. *)

type range = Whole | From of int * int option | Tail of int | Unsatisfiable

val parse_range : string option -> range
(** [request.http_range]: [None] is [Whole]. *)

val parse_http_date : string -> int option
(** Seconds since the epoch, the time zone ignored as [parse_http_date] ignores
    it. *)

val serve :
  fs:_ Eio.Path.t ->
  root:Static_policy.root ->
  Http.Request.t ->
  path:string ->
  Ws_http.response_action
(** {pre} [path] is the decoded request path, [/static] or under [/static/],
    of a request the front admitted for the static route. *)

(** {1 For the other routes that answer with a file} *)

type body =
  | No_length  (** 304: no [Content-Length], no body *)
  | Text of string  (** with its [Content-Length] *)
  | Empty_chunked  (** aiohttp's empty [StreamResponse] *)
  | File of { file : Eio.File.ro_ty Eio.Resource.t; offset : int; count : int }
  | Descriptor of { fd : Unix.file_descr; offset : int; count : int }

val answer :
  Http.Request.t ->
  int ->
  (string * string) list ->
  body ->
  Ws_http.response_action
(** The status, the fields in order, then the body's framing and [Connection];
    no body for HEAD. *)

val file_response :
  fs:_ Eio.Path.t ->
  Http.Request.t ->
  csp:(string * string) list ->
  string ->
  Ws_http.response_action
(** [web.FileResponse(path, headers=...)]: [csp] are the extra fields, the file
    is the path given (a [.br] or [.gz] sibling as above). *)

val descriptor_response :
  Http.Request.t ->
  fields:(string * string) list ->
  Unix.file_descr ->
  Ws_http.response_action
(** [view._DescriptorResponse]: [FileResponse] of the open descriptor, not of
    a path: the conditions, ranges, [ETag] and [Last-Modified] of the file the
    descriptor holds, [fields] ([Content-Type] included) on every answer, no
    compressed sibling. {b post} the descriptor is closed once the answer is
    written (or at once when the action is not a stream). *)

(** The files [server.py] serves outside [/static], each a [FileResponse] of a
    fixed file under the static directory. *)
type app_file =
  | Service_worker
      (** [/sw.js]: [sw.js], [text/javascript; charset=utf-8],
          [Cache-Control: no-cache] *)
  | Manifest
      (** [/manifest.webmanifest]: [manifest.webmanifest],
          [application/manifest+json], [Cache-Control: no-cache] *)
  | Favicon  (** [/favicon.svg]: [favicon.svg], the guessed type *)

val serve_app_file :
  fs:_ Eio.Path.t ->
  root:Static_policy.root ->
  Http.Request.t ->
  app_file ->
  Ws_http.response_action
(** [web.FileResponse(STATIC / name, headers=...)]: no [/static] policy, with
    the same conditional requests, ranges and compressed siblings as {!serve}.
    The constructor's [Content-Type] and [Cache-Control] are written on every
    answer (304, 412, 416 and the empty 403 and 404 included), as aiohttp
    keeps them; a given [Content-Type] replaces the guessed one. The file is
    one of a closed set: no request text names it. *)
