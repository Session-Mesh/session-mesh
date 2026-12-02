(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type view = { pending : int list; moved : (int * string) list }

(* an immutable copy: the producer reads it from a system thread *)
type t = view Atomic.t

let create () = Atomic.make { pending = []; moved = [] }
let publish t ~pending ~moved = Atomic.set t { pending; moved }
let pending t pid = List.mem pid (Atomic.get t).pending

let moved t =
  List.map (fun (pid, name) -> (string_of_int pid, `String name)) (Atomic.get t).moved
