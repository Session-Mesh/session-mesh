(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Group G6 of the route port, answered by the front: [GET /api/docs]
    ([recent_docs] of [server.py]), of the [Owner] class.

    Forwarded, and why: the History routes ([/api/history],
    [/api/history/search], [/api/history/{agent}/{sid}] GET and DELETE,
    [/api/history/resume]). Their index (the scan, its generation, the cache
    file [history.json] and the [mesh-history] database it keeps in step) is
    state of [server.py], which also reads it for every [/api/sessions] listing:
    a second index in the front would scan and write the same cache and
    database. DELETE and resume also take [server.py]'s organisation and restore
    locks and its live-session listing, and resume starts a session. They move
    when the session listing moves (G7a, G7b). *)

type backends = { home : unit -> string; blocking : 'a. (unit -> 'a) -> 'a }

val routes : backends -> Route_handler.native list

val real_backends : getenv:(string -> string option) -> backends
(** [HOME], or the user's home directory from the password database, as
    [Path.home()] reads it. *)

(** {1 For the tests} *)

val recent_docs : ?limit:int -> string -> string list
(** [recent_docs(limit=40)] under a home directory: the documents of [~/notes]
    (4 levels; html, htm, md, pdf) and the html, htm and pdf files of [~/dev] (3
    levels), hidden directories and [node_modules], [_build], [target], [vendor]
    skipped, a symbolic link to a directory not entered, newest first (then the
    path, in reverse code point order). *)

val json_strings : string list -> string
(** [json.dumps] of a list of paths: a byte that is not UTF-8 is the lone
    surrogate [surrogateescape] makes of it ([\udcXX]). *)
