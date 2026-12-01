(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server.client_version]: the short hash of the client files as they are now,
    which [GET /api/sessions] announces so that a page left open across a deploy
    notices it is stale. Hashed again only when a file's modification time or
    size changes. *)

type t

val client_files : string list
(** [CLIENT_FILES], before the catalogs of [i18n/]. *)

val create : static:string -> t
(** [static]: the folder of the client files ([server.STATIC]). *)

val get : t -> string
(** Twelve hexadecimal digits of SHA-256 over each file of [client_files] then
    each [i18n/*.json] by name: its name, a NUL, its bytes, a NUL.
    @raise Unix.Unix_error when a file is missing, as Python's [stat] raises. *)
