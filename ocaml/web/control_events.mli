(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Current open and approval projections, shared by the connected owner pages.
    A connection waits for a read started after it subscribed. Reads are
    serialized, and a mutation during a read schedules another read. *)

type t

val start :
  sw:Eio.Switch.t -> clock:_ Eio.Time.clock ->
  (unit -> (string * Yojson.Safe.t) list) -> t

val notify : t -> unit
val after_write : t -> Http.Request.t -> Ws_http.response_action -> unit
val serve : t -> Ws_conn.t -> Ws_close.t
