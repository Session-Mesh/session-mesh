(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let organisation = Eio.Mutex.create ()
let restore = Eio.Mutex.create ()

let with_lock lock f =
  Eio.Mutex.lock lock;
  Fun.protect ~finally:(fun () -> Eio.Mutex.unlock lock) f
