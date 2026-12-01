(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

external page_size_raw : unit -> int = "mesh_observability_page_size"
external clk_tck_raw : unit -> int = "mesh_observability_clk_tck"
external is_linux : unit -> bool = "mesh_observability_is_linux"

let linux = is_linux ()
let positive n = if n > 0 then Some n else None
let page_size () = positive (page_size_raw ())
let clock_ticks () = positive (clk_tck_raw ())

(* open(path).read() on a file of /proc: its length is not known beforehand *)
let read_file path =
  match open_in_bin path with
  | exception Sys_error _ -> None
  | channel -> (
      Fun.protect
        ~finally:(fun () -> close_in_noerr channel)
        (fun () ->
          let buffer = Buffer.create 512 and chunk = Bytes.create 4096 in
          let rec go () =
            match input channel chunk 0 (Bytes.length chunk) with
            | 0 -> Some (Buffer.contents buffer)
            | n ->
                Buffer.add_subbytes buffer chunk 0 n;
                go ()
            | exception Sys_error _ -> None
          in
          go ()))

module Reads = Procfs.Make (struct
  let linux = linux
  let page_size = page_size
  let read_file = read_file
end)

let read_process = Reads.read_process
let read_start_ticks = Reads.read_start_ticks
