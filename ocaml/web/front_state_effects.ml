(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Process_table = Mesh_discover.Process_table
module Agents = Mesh_discover.Agents

let read_file path =
  match In_channel.with_open_bin path In_channel.input_all with
  | text -> Some text
  | exception Sys_error _ -> None

let random_bytes n =
  match In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n) with
  | bytes -> bytes
  | exception (Sys_error _ | End_of_file) ->
      failwith "front state: /dev/urandom cannot be read"

let host_of_outcome : Host_request.outcome -> Front_state.host_reply = function
  | Host_request.Reply reply -> Front_state.Reply reply
  | Host_request.Refused text -> Front_state.Refused text
  | Host_request.Refused_not_text -> Front_state.Refused_not_text
  | Host_request.Unreachable -> Front_state.Unreachable

(* discover.snapshot on Linux: every /proc/<pid>/stat that parses *)
let proc_table () =
  let entries = try Sys.readdir "/proc" with Sys_error _ -> [||] in
  Array.to_list entries
  |> List.filter_map (fun d ->
         match int_of_string_opt d with
         | Some pid when String.for_all (fun c -> c >= '0' && c <= '9') d -> (
             match read_file (Printf.sprintf "/proc/%d/stat" pid) with
             | None -> None
             | Some text -> (
                 match
                   Process_table.Proc_stat.parse
                     (Process_table.Proc_stat.decode text)
                 with
                 | Ok st -> Some (pid, st)
                 | Error `Malformed -> None))
         | Some _ | None -> None)
  |> Process_table.of_list

let cmdline pid =
  match read_file (Printf.sprintf "/proc/%d/cmdline" pid) with
  | None -> []
  | Some text -> (
      match String.split_on_char '\000' text with
      | parts -> (
          match List.rev parts with "" :: rest -> List.rev rest | _ -> parts))

(* discover.proc_start: boot time plus the start ticks; USER_HZ is 100 on
   Linux (os.sysconf("SC_CLK_TCK")), which OCaml cannot query *)
let proc_start pid =
  let ticks =
    Option.bind (read_file (Printf.sprintf "/proc/%d/stat" pid)) (fun text ->
        match String.rindex_opt text ')' with
        | None -> None
        | Some i -> (
            let rest = String.sub text (i + 1) (String.length text - i - 1) in
            let fields =
              List.filter (( <> ) "") (String.split_on_char ' ' (String.trim rest))
            in
            match List.nth_opt fields 19 with
            | Some f -> int_of_string_opt f
            | None -> None))
  in
  let btime =
    Option.bind (read_file "/proc/stat") (fun text ->
        String.split_on_char '\n' text
        |> List.find_map (fun line ->
               match String.split_on_char ' ' line with
               | "btime" :: v :: _ -> int_of_string_opt v
               | _ -> None))
  in
  match (ticks, btime) with
  | Some t, Some b -> float_of_int b +. (float_of_int t /. 100.)
  | _ -> 0.

let pi_foreground ~leader ~reported =
  let procs = proc_table () in
  match (Process_table.find procs leader, Process_table.find procs reported) with
  | Some l, Some r
    when l.Process_table.tpgid > 0 && r.Process_table.pgrp = l.tpgid -> (
      match Agents.session_agent procs ~cmdline leader with
      | Some (pid, Agents.Pi) when pid = reported ->
          let started = proc_start reported in
          if started > 0. then Some (reported, started) else None
      | Some
          ( _,
            ( Agents.Pi | Agents.Claude | Agents.Codex | Agents.Opencode
            | Agents.Gemini | Agents.Agy | Agents.Vibe | Agents.Copilot ) )
      | None ->
          None)
  | _ -> None

let real ~net ~clock ~pty_socket =
  let pty = Term_session.unix_pty ~net pty_socket in
  let host request = host_of_outcome (Host_request.request pty ~clock request) in
  let module Client = Pty_client.Make ((val Pty_client.unix ~net pty_socket)) in
  let typed : 'a. 'a Pty_op.t -> ('a, Pty_error.t) result =
   fun op -> Client.call ~clock op
  in
  let log line = print_endline line in
  {
    Front_state.wall = Unix.gettimeofday;
    mono = (fun () -> Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9);
    sleep = Eio.Time.sleep clock;
    random_bytes;
    host;
    pty = typed;
    read_host =
      (fun () ->
        let order = Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9 in
        match host (`Assoc [ ("op", `String "list") ]) with
        | Front_state.Reply (`List raw) ->
            { Front_state.raw; listed = true; identity = None; order }
        | Front_state.Reply _ | Front_state.Refused _
        | Front_state.Refused_not_text | Front_state.Unreachable ->
            { Front_state.raw = []; listed = false; identity = None; order });
    pi_foreground;
    claim_conversation =
      (fun claim ->
        (* the identity registry is still server.py's (respawn.claim_identity) *)
        log
          (Printf.sprintf "event: conversation of %s not recorded: no registry"
             claim.Front_state.name));
    wake_trigger = (fun () -> ());
    log;
    https = Front_state.Https.stub;
  }
