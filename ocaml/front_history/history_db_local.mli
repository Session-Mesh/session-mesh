(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The [mesh-history] database served in the front's own process: a
    {!Mesh_history_db_sync.TRANSPORT} whose exchange is
    {!Mesh_history_protocol.handle_line} on the store, where [history_db.py]
    writes the same request line to a child [mesh-history] and reads its reply
    line. The database, its requests and replies are the same; no child process
    runs.

    Where the database is: [history.sqlite] beside the [history.json] cache, as
    [_db_spawn] passes [MESH_HISTORY_DB] to the helper. The file is created
    with mode 0600 before SQLite opens it (the helper runs under umask 077; the
    front's umask is not changed), so its journal files take the same mode.

    When it is used ([_db_command]): never with [MESH_HISTORY_DB_DISABLE] set;
    not when [MESH_HISTORY_CMD] is set, which {!History_db_process} serves.
    Otherwise always: the front carries the store, where [server.py] looks for
    the [mesh-history] executable (a bundle carries both). *)

type config = {
  database : string;  (** the [history.sqlite] path *)
  getenv : string -> string option;  (** an empty value counts as unset *)
}

val database_of_cache_file : string -> string
(** [CACHE_FILE.with_name("history.sqlite")]. *)

val enabled : config -> bool

module Make (_ : sig
  val config : config
end) : Mesh_history_db_sync.TRANSPORT
(** [start] opens nothing: the store opens at the first request, as the helper
    opens it at its first line. [exchange] ignores [timeout] (the call runs to
    its end in the caller's thread). [stop] and [shutdown] close the store; the
    next [start] opens it again. *)
