(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server.py]'s [client_version()]: a short hash of the client files as they
    are now, carried by the interface page ([__CLIENT_VERSION__]) and, later, by
    [/api/sessions].

    The files are [CLIENT_FILES] then every [static/i18n/*.json] in sorted order
    ([client_files()]: [pathlib]'s [glob], which also lists names that start
    with a dot, directories and dangling links). The hash is
    [sha256(name ‖ NUL ‖ bytes ‖ NUL ...)], its first 12 hexadecimal digits; it
    is recomputed only when a file's [(st_mtime_ns, st_size)] changed, as
    [_client_version_cache] does. *)

type t
(** The static directory and the cache of its last hash. *)

type version = private string
(** 12 lowercase hexadecimal digits. *)

val create : Static_policy.root -> t
(** The cache of the static directory, empty. *)

val client_files : t -> string list
(** [client_files()]: the names, relative to the static directory. *)

val current : t -> version
(** {b post} the hash of the files now. {b violators} a file that cannot be
    [stat]ed or read (a missing [CLIENT_FILES] entry, a dangling [i18n] link, an
    [i18n] directory named [*.json]). {b violates} raises [Unix.Unix_error] or
    [Sys_error], as [client_version()] raises [OSError]: the route answers
    aiohttp's 500. *)
