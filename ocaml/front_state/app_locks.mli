(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** server.py's application locks, [app["restore_lock"]] and
    [app["organisation_lock"]]: one of each per process, as there is one
    application per server. The lifecycle routes ([front_lifecycle]) and the
    native listing producer ([front_listing], whose [_record_listing] runs
    under the organisation lock) share them. Lock order: [restore], then
    [organisation]. Fibers of one domain only; not reentrant. *)

val organisation : Eio.Mutex.t
val restore : Eio.Mutex.t

val with_lock : Eio.Mutex.t -> (unit -> 'a) -> 'a
(** Held while [f] runs, released however it ends (an exception or a
    cancellation included), as [async with lock]. *)
