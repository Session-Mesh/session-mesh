(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type kind = Regular | Directory | Other

type t = { kind : kind; size : int; mtime_sec : int; mtime_nsec : int }

type raw = int * int * int * int

external raw_stat : string -> bool -> raw = "mesh_web_stat"
external raw_fstat : Unix.file_descr -> raw = "mesh_web_fstat"

let of_raw (k, size, mtime_sec, mtime_nsec) =
  let kind = match k with 0 -> Regular | 1 -> Directory | _ -> Other in
  { kind; size; mtime_sec; mtime_nsec }

let stat path = of_raw (raw_stat path true)
let lstat path = of_raw (raw_stat path false)
let fstat fd = of_raw (raw_fstat fd)
let mtime_ns t = (t.mtime_sec * 1_000_000_000) + t.mtime_nsec

let mtime_after t seconds =
  t.mtime_sec > seconds || (t.mtime_sec = seconds && t.mtime_nsec > 0)

external raise_nofile : unit -> int = "mesh_web_raise_nofile"
