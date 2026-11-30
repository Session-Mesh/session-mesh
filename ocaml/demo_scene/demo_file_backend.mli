(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The private-file backend: the files [demo-scenes.json] and
    [demo-catalogs.json] of one directory, under one exclusive BSD [flock] on
    [demo-scenes.json.lock] (the lock the Python module takes, so both can
    run during a rollback). It refuses a directory that is not a private
    directory of the user (mode 0700), a lock or file that is not a regular
    file of the user with mode 0600 and one link, a link in place of a file,
    and a file over 8 MiB; writes replace the file atomically with mode
    0600. *)

include Demo_store.BACKEND

val of_scenes_path : Board_ids.Store_path.t -> t
(** The backend of [<dir>/demo-scenes.json]; the catalogs are
    [<dir>/demo-catalogs.json]. *)
