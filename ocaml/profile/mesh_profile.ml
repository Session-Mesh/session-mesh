(******************************************************************************)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                  *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                           *)
(******************************************************************************)

(* Each request takes one activation snapshot. A request accepted while
   profiling is enabled finishes its spans even if profiling is stopped. *)
type trace = int option

let enabled = Atomic.make false
let sequence = Atomic.make 0
let set_enabled value = Atomic.set enabled value

let trace () =
  if Atomic.get enabled then Some (Atomic.fetch_and_add sequence 1) else None

let install_signals () =
  Sys.set_signal Sys.sigusr1 (Sys.Signal_handle (fun _ -> set_enabled true));
  Sys.set_signal Sys.sigusr2 (Sys.Signal_handle (fun _ -> set_enabled false))

external thread_cpu_ns : unit -> int64 = "mesh_profile_thread_cpu_ns"

let span trace label run =
  match trace with
  | None -> run ()
  | Some id ->
      match (Mtime_clock.now (), thread_cpu_ns ()) with
      | exception Sys_error _ -> run ()
      | started, cpu_started ->
          Fun.protect run ~finally:(fun () ->
              (* Timing and logging are best effort. Format the entire line
                 before writing so system threads cannot interleave fields. *)
              try
                let cpu_ended = thread_cpu_ns () in
                let ended = Mtime_clock.now () in
                let ms = Mtime.Span.to_float_ns (Mtime.span started ended) /. 1e6 in
                let cpu_ms =
                  if cpu_started < 0L || cpu_ended < cpu_started then -1.
                  else Int64.to_float (Int64.sub cpu_ended cpu_started) /. 1e6 in
                let line =
                  Printf.sprintf "mesh-profile trace=%d span=%s start_ns=%Ld duration_ms=%.3f cpu_ms=%.3f\n"
                    id label (Mtime.to_uint64_ns started) ms cpu_ms
                in
                output_string stderr line;
                flush stderr
              with _ -> ())
