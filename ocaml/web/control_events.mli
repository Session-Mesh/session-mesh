(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Current open and approval projections, shared by the connected owner pages.
    Each field is read independently; a slow store cannot block another field.
    A connection waits for a read started after it subscribed to each field.
    Reads of the same field are serialized, and a mutation during a read
    schedules another read. An unavailable field may be omitted. *)

type t

val start :
  sw:Eio.Switch.t -> clock:_ Eio.Time.clock ->
  (string * (unit -> Yojson.Safe.t option)) list -> t

val notify : t -> unit
val after_write : t -> Http.Request.t -> Ws_http.response_action -> unit
val serve : t -> Ws_conn.t -> Ws_close.t
