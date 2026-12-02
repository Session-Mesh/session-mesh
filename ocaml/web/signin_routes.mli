(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The sign-in group answered by the front: [GET /login] ([login_page]),
    [POST /login] ([login_post]), [POST /api/logout] ([api_logout]) and
    [POST /api/logout-all] ([api_logout_all]), on {!Legacy_owner}.

    This is the owner's authentication boundary: the master token typed into
    the page becomes the [mesh_auth] cookie, and the cookie generation on disk
    revokes every cookie at once.

    - [GET /login] (public): with a [token] query parameter (yarl's first
      value) equal to the master token ({!Master_token.matches}), a 302 to [/]
      with the cookie of {!Legacy_owner.sign_in}; with any other value, one
      second's wait then the page; without one, the page at once. The page is
      [FileResponse(STATIC / "login.html")] with [LOGIN_CSP]
      ({!Static_files.file_response}).
    - [POST /login] (public): [request.post()]'s [token] field, then the same
      check; refused, one second's wait then a 302 to [/login?bad=1]. The
      wait is per request, as [asyncio.sleep(1)]: there is no lockout.
    - [POST /api/logout] (owner): [{"ok": true}] and the cookie cleared
      ({!Legacy_owner.sign_out_cookies}).
    - [POST /api/logout-all] (owner): the generation raised
      ({!Legacy_owner.Generation_cache.bump}), then [after_revocation] (the
      front's terminal sockets closed with 1008 ["logout"], the settings
      elevations forgotten), then [{"ok": true, "generation": N}] with the
      cookie cleared. A generation that cannot be raised is aiohttp's 500 and
      nothing else happens.

    The [Secure] attribute follows [public_origin(request)]: the forwarded
    scheme counts only from a loopback peer ({!Origin.public_origin}); when a
    forwarded field is repeated, the first is read, as aiohttp's
    [headers.get].

    The form of [POST /login], as [request.post()] reads it: a body is read
    only for [application/x-www-form-urlencoded] (the media type of
    aiohttp's [parse_content_type]: case-insensitive, parameters after [;]);
    any other type gives an empty form (no token). The body is bounded by the
    application's 1 MiB ([client_max_size], 413 above), trailing ASCII white
    space removed, decoded with the [charset] parameter (the first; UTF-8
    when absent or empty), then split as [parse_qsl(keep_blank_values=True)]:
    pieces on ['&'], each at its first ['='], ['+'] a space, [%XX] escapes
    decoded with U+FFFD for an invalid sequence; the first [token] wins. A
    body the charset does not decode is aiohttp's 500, as the
    [UnicodeDecodeError] Python raises.

    Deviations, each refusing what Python might accept, never the reverse:
    - [multipart/form-data] is not parsed: its form has no token (Python reads
      its fields). The sign-in page and the command line send the URL-encoded
      form.
    - A request [Content-Encoding] is not undone: the raw bytes are read
      (aiohttp decompresses gzip, deflate, br and zstd first).
    - A [charset] outside the UTF-8, ASCII and Latin-1 names of Python's codec
      registry is aiohttp's 500 (Python decodes any codec it knows; an unknown
      name raises [LookupError], a 500 there too). *)

type t

val create :
  fs:_ Eio.Path.t ->
  delay:(unit -> unit) ->
  after_revocation:(unit -> unit) ->
  conf_dir:string ->
  proxy_trust:Origin.proxy_trust ->
  Static_policy.root ->
  (t, string) result
(** Reads the master token ([<conf_dir>/token], {!Front_auth.read_token}) and
    opens its own cache of the cookie generation ([<conf_dir>/cookie-generation]):
    a bump replaces the file (a new inode), so the front's admission sees it
    on its next request. [delay]: the wait after a refused token (one second
    in [mesh-web]). [after_revocation]: run once the generation is raised.
    {violators} a missing, unreadable, empty or short token.
    {violates} [Error] with the reason. *)

val routes : t -> Route_handler.native list
(** The four routes, in registry order. *)

(** {1 For the tests} *)

type form =
  | Token of string option
      (** The form's first [token] value ([None]: no such field). *)
  | Undecodable  (** the charset does not decode the body: 500 *)

val reads_body : content_type:string option -> bool
(** Whether [request.post()] reads the body: the media type is
    [application/x-www-form-urlencoded]. [content_type]: the first
    [Content-Type] value. *)

val form_of_body : content_type:string option -> string -> form
(** {pre} the whole body, within the 1 MiB bound; [""] when {!reads_body} is
    false. *)
