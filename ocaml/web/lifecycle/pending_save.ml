(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = { lock : Eio.Mutex.t; write : string -> (unit, string) result }

let create ~write = { lock = Eio.Mutex.create (); write }

(* protect:false: a cancelled save releases the mutex; the next one rewrites the whole table *)
let save t ~snapshot = Eio.Mutex.use_ro t.lock (fun () -> t.write (snapshot ()))
