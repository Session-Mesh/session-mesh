(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The [mesh-history] database through the child process [MESH_HISTORY_CMD]
    names: the transport of [history_db.py] ([_db_spawn], [_db_exchange],
    [close]). Used instead of {!History_db_local} when that variable is set:
    the front then starts the executable it names, as [server.py] does.

    The child gets the front's environment with [MESH_HISTORY_DB] set to
    [history.sqlite] beside the [history.json] cache, and the front's stderr.
    One request is one JSON line on its stdin, written without blocking until
    the deadline; one reply is one line on its stdout. A read not answered in
    time is abandoned and its late reply dropped before the next exchange
    ({!Mesh_history_db_sync.TRANSPORT.Read_timeout}); a write not answered in
    time is a [Timeout], and the sync layer stops the helper.

    Where [history_db.py] would let [subprocess] look a name without a slash
    up in [PATH], the front starts the file of that name in its working
    directory: the one whose execute permission was checked. The readiness
    waits use [poll(2)], which accepts any descriptor number; a helper found
    gone by [alive] has its pipes closed there. *)

val command : getenv:(string -> string option) -> string option
(** [MESH_HISTORY_CMD] when it is set and not empty. *)

module Make (_ : sig
  val command : string
  val config : History_db_local.config
end) : Mesh_history_db_sync.TRANSPORT
(** [start] is [`No_helper] with [MESH_HISTORY_DB_DISABLE] set or when
    [command] is not executable ([_db_command]), [`Cannot_start] when it cannot
    be started. *)
