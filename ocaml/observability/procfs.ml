(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let max_exact = 1 lsl 53

module Start_ticks = struct
  type t = int

  let of_int i = if i >= 0 then Some i else None
  let to_int i = i
  let equal = Int.equal
end

module Cpu_ticks = struct
  type t = int

  let of_int i = if i >= 0 && i <= max_exact then Some i else None
  let to_int i = i
end

module Rss = struct
  type t = int

  let of_int i = if i >= 0 then Some i else None
  let to_int i = i
end

module Clock_hz = struct
  type t = int

  let of_int i = if i > 0 && i <= max_exact then Some i else None
  let to_int i = i
end

module Reading = struct
  type t = { sid : int; start_ticks : int; cpu_ticks : int; rss_bytes : int }
end

let rindex_paren text =
  let found = ref None in
  Array.iteri (fun i c -> if Uchar.to_int c = Char.code ')' then found := Some i) text;
  !found

let parse_stat text =
  match rindex_paren text with
  | None -> None
  | Some rp -> (
      let from = rp + 2 in
      let rest = if from >= Array.length text then [||] else Array.sub text from (Array.length text - from) in
      let fields = Array.of_list (Pytext.split rest) in
      let int_at i = if i < Array.length fields then Pytext.int_of fields.(i) else None in
      match (int_at 3, int_at 11, int_at 12, int_at 19) with
      | Some sid, Some utime, Some stime, Some start -> Some (sid, utime + stime, start)
      | _ -> None)

module type FS = sig
  val linux : bool
  val page_size : unit -> int option
  val read_file : string -> string option
end

module Make (F : FS) = struct
  let text path = Option.bind (F.read_file path) Pytext.decode_file

  let read_process pid =
    if not F.linux then None
    else
      let base = Printf.sprintf "/proc/%d/" (Pid.to_int pid) in
      match text (base ^ "stat") with
      | None -> None
      | Some first -> (
          let before = parse_stat first in
          match text (base ^ "statm") with
          | None -> None
          | Some statm -> (
              match text (base ^ "stat") with
              | None -> None
              | Some second -> (
                  let after = parse_stat second in
                  let pages = match Pytext.split statm with _ :: second :: _ -> Pytext.int_of second | _ -> None in
                  match (pages, F.page_size ()) with
                  | Some pages, Some size when size > 0 && pages <= max_int / size -> (
                      let resident = pages * size in
                      match (before, after) with
                      | Some (sid0, _, start0), Some (sid, cpu_ticks, start_ticks)
                        when resident >= 0 && sid0 = sid && start0 = start_ticks ->
                          Some { Reading.sid; start_ticks; cpu_ticks; rss_bytes = resident }
                      | _ -> None)
                  | _ -> None)))

  let read_start_ticks pid =
    if not F.linux then None
    else
      match text (Printf.sprintf "/proc/%d/stat" (Pid.to_int pid)) with
      | None -> None
      | Some stat -> (
          match parse_stat stat with Some (_, _, start) -> Start_ticks.of_int start | None -> None)
end
