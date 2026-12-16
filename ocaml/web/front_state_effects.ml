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

let pi_foreground_linux ~leader ~reported =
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

let same_process (a : Mesh_platform.process) (b : Mesh_platform.process) =
  a.pid = b.pid && a.ppid = b.ppid && a.pgrp = b.pgrp && a.sid = b.sid
  && a.tpgid = b.tpgid && a.comm = b.comm && a.incarnation = b.incarnation

let live_process (p : Mesh_platform.process) = p.state <> 'Z' && p.state <> 'X'

let exact_seconds incarnation =
  (* Float integers are exact only through 2^53. The additional round trip
     check makes the conversion safe even if the unit scale changes. *)
  let max_exact = 9_007_199_254_740_991L in
  if incarnation <= 0L || incarnation > max_exact then None
  else
    let seconds = Int64.to_float incarnation /. 1_000_000. in
    let round_trip = Float.round (seconds *. 1_000_000.) in
    if
      Float.is_finite seconds && seconds > 0.
      && Float.is_finite round_trip
      && round_trip = Int64.to_float incarnation
      && Int64.of_float round_trip = incarnation
    then Some seconds
    else None

let pi_foreground_macos ~platform ~leader ~reported =
  match platform.Mesh_pty_processes.scan () with
  | Error _ -> None
  | Ok ({ Mesh_platform.processes; skipped } as scan) ->
      let by_pid = Hashtbl.create (List.length processes) in
      List.iter (fun (p : Mesh_platform.process) -> Hashtbl.replace by_pid p.pid p) processes;
      if skipped <> 0 || Hashtbl.length by_pid <> List.length processes then None
      else
        match (Hashtbl.find_opt by_pid leader, Hashtbl.find_opt by_pid reported) with
        | Some leader_at_scan, Some reported_at_scan
          when leader_at_scan.sid = leader
               && reported_at_scan.sid = leader
               && leader_at_scan.tpgid > 0
               && reported_at_scan.pgrp = leader_at_scan.tpgid ->
            let stable = ref true in
            let checked_platform =
              {
                platform with
                command_line =
                  (fun pid ->
                    let expected = Hashtbl.find_opt by_pid pid in
                    let check () =
                      match (expected, platform.process pid) with
                      | Some expected, Ok current
                        when live_process expected && live_process current
                             && same_process expected current -> ()
                      | Some _, Ok _ | None, Ok _
                      | Some _, Error (Mesh_platform.Unsupported _)
                      | Some _, Error Mesh_platform.Not_found
                      | Some _, Error Mesh_platform.Denied
                      | Some _, Error (Mesh_platform.Malformed _)
                      | None, Error (Mesh_platform.Unsupported _)
                      | None, Error Mesh_platform.Not_found
                      | None, Error Mesh_platform.Denied
                      | None, Error (Mesh_platform.Malformed _) ->
                          stable := false
                    in
                    check ();
                    let result = platform.command_line pid in
                    check ();
                    (match result with
                    | Ok (_ :: _) -> ()
                    | Ok []
                    | Error (Mesh_platform.Unsupported _)
                    | Error Mesh_platform.Not_found
                    | Error Mesh_platform.Denied
                    | Error (Mesh_platform.Malformed _) ->
                        stable := false);
                    result);
              }
            in
            let round = Mesh_agent_round.of_scan checked_platform scan in
            let revalidate pid expected =
              match platform.process pid with
              | Ok current
                when live_process expected && live_process current
                     && same_process expected current -> true
              | Ok _
              | Error (Mesh_platform.Unsupported _)
              | Error Mesh_platform.Not_found
              | Error Mesh_platform.Denied
              | Error (Mesh_platform.Malformed _) ->
                  false
            in
            let session_processes = Mesh_agent_round.session round leader in
            let relevant_pids =
              List.fold_left
                (fun pids (p : Mesh_platform.process) ->
                  p.pid :: (if Hashtbl.mem by_pid p.ppid then p.ppid :: pids else pids))
                [] session_processes
              |> List.sort_uniq compare
            in
            let relevant_stable () =
              List.for_all
                (fun pid ->
                  match Hashtbl.find_opt by_pid pid with
                  | Some p -> revalidate pid p
                  | None -> false)
                relevant_pids
            in
            let stable_before_selection = relevant_stable () in
            let classify round process =
              (* The shared detector trusts [comm] before it asks for argv.
                 Read argv for every classified process so a reusable pid
                 cannot inherit a comm-only Pi identity. *)
              ignore (Mesh_agent_round.argv round process.Mesh_platform.pid);
              Mesh_agent_session.kind_of round process
            in
            let frame = Mesh_agent_session.frame ~classify round ~sid:leader in
            let records_stable = relevant_stable () in
            let final_leader = platform.process leader
            and final_reported = platform.process reported in
            let final_relation =
              match final_leader with
              | Error (Mesh_platform.Unsupported _)
              | Error Mesh_platform.Not_found
              | Error Mesh_platform.Denied
              | Error (Mesh_platform.Malformed _) -> false
              | Ok l -> (
                  match final_reported with
                  | Error (Mesh_platform.Unsupported _)
                  | Error Mesh_platform.Not_found
                  | Error Mesh_platform.Denied
                  | Error (Mesh_platform.Malformed _) -> false
                  | Ok r ->
                      live_process l && live_process r
                      && same_process leader_at_scan l
                      && same_process reported_at_scan r
                      && l.sid = leader && l.tpgid > 0
                      && r.sid = leader && r.pgrp = l.tpgid)
            in
            (match (frame.agent, exact_seconds reported_at_scan.incarnation) with
            | Some (agent, "pi"), Some seconds
              when !stable && stable_before_selection && records_stable
                   && final_relation
                   && agent.Mesh_platform.pid = reported
                   && Mesh_agent_session.agent_in_foreground frame ->
                Some (reported, seconds)
            | _ -> None)
        | _ -> None

let pi_foreground ~leader ~reported =
  match Mesh_platform.platform with
  | Mesh_platform.Macos ->
      pi_foreground_macos ~platform:Mesh_pty_processes.live ~leader ~reported
  | Mesh_platform.Linux | Mesh_platform.Other _ ->
      pi_foreground_linux ~leader ~reported

module For_testing = struct
  let pi_foreground_macos = pi_foreground_macos
end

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
