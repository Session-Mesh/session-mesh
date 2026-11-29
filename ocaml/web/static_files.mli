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
