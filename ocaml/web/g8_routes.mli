(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Group G8 of the route port, the part the front answers from the static
    directory alone: the interface page and the installable-app files.

    - [GET /] ([index], class [Owner]): [index.html] read as [read_text] reads
      it (UTF-8, universal newlines), [__CLIENT_VERSION__] replaced by
      {!Client_version.current}, then each of the fifteen stamped assets'
      [/static/<name>] replaced by [/static/<name>?v=<int(st_mtime)>], in
      [server.py]'s order; [text/html; charset=utf-8], [Cache-Control: no-store]
      and [INDEX_CSP] ({!Static_policy.index_csp}).
    - [GET /sw.js] ([service_worker], [Public]): [FileResponse] with
      [text/javascript; charset=utf-8] and [Cache-Control: no-cache].
    - [GET /manifest.webmanifest] ([manifest], [Public]): [FileResponse] with
      [application/manifest+json] and [Cache-Control: no-cache].
    - [GET /favicon.svg] ([Public]): [FileResponse] with the guessed type.

    The six [/api/transcribe*] routes stay forwarded: the dictation worker is a
    child of [server.py] (its bridge secret, principal confirmation and transfer
    capacity live in that process).

    Each handler takes the proof of its route's class: the page's handler an
    [Auth.owner Auth.request], so it cannot be bound to a public route. A file
    that cannot be read raises, which {!Route_handler.run} answers with
    aiohttp's 500 as [server.py] does. *)

val routes :
  fs:Eio.Fs.dir_ty Eio.Path.t -> Static_policy.root -> Route_handler.native list
(** The four native routes, in registry order. *)

val index_html : Static_policy.root -> Client_version.t -> string
(** The page [index()] answers (for the tests). Raises as {!routes}' handler
    does. *)
