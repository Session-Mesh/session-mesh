(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let leader_pid = 101
let pi_pid = 202
let incarnation = 1_700_000_000_000_000L

let process ?(ppid = 1) ?(pgrp = 101) ?(sid = 101) ?(tpgid = 202)
    ?(comm = "zsh") ?(incarnation = incarnation) pid : Mesh_platform.process =
  { pid; ppid; pgrp; sid; tpgid; comm; state = 'S'; incarnation }

type config = {
  skipped : int;
  argv : (int * string list) list;
  argv_error : bool;
  argv_denied_pids : int list;
  scan_error : bool;
  duplicate : bool;
  pi_comm : string;
  pi_incarnation : int64;
  mutate : (int -> Mesh_platform.process -> Mesh_platform.process) option;
  mutate_on_call : (int -> int -> Mesh_platform.process -> Mesh_platform.process) option;
}

let platform config () =
  let leader = process leader_pid and pi = process ~ppid:leader_pid ~pgrp:202
      ~comm:config.pi_comm ~incarnation:config.pi_incarnation pi_pid in
  let base = [ leader; pi ] in
  let scanned = ref false in
  let process_calls = ref 0 in
  let current p =
    incr process_calls;
    let p =
      match (if !scanned then config.mutate else None) with
      | Some change -> change p.Mesh_platform.pid p
      | None -> p
    in
    match (if !scanned then config.mutate_on_call else None) with
    | Some change -> change !process_calls p.Mesh_platform.pid p
    | None -> p
  in
  {
    Mesh_pty_processes.scan = (fun () ->
      scanned := true;
      if config.scan_error then Error Mesh_platform.Denied
      else
        Ok
          { Mesh_platform.processes = (if config.duplicate then base @ [ pi ] else base);
            skipped = config.skipped });
    process = (fun pid -> match List.find_opt (fun p -> p.Mesh_platform.pid = pid) base with
      | Some p -> Ok (current p)
      | None -> Error Mesh_platform.Not_found);
    command_line = (fun pid ->
      if config.argv_error || List.mem pid config.argv_denied_pids then Error Mesh_platform.Denied
      else Ok (Option.value ~default:[] (List.assoc_opt pid config.argv)));
    working_directory = (fun _ -> Error (Mesh_platform.Unsupported "test"));
    open_file_paths = (fun _ -> Error (Mesh_platform.Unsupported "test"));
    process_owner = (fun _ -> Error (Mesh_platform.Unsupported "test"));
  }

let pi_argv = [ "node"; "/opt/pi-coding-agent/dist/bundle/cli.js" ]
let config ?(skipped = 0) ?(argv = [ leader_pid, [ "zsh" ]; pi_pid, pi_argv ])
    ?(argv_error = false) ?(argv_denied_pids = []) ?(scan_error = false)
    ?(duplicate = false) ?(pi_comm = "node")
    ?(pi_incarnation = incarnation) ?mutate ?mutate_on_call () =
  { skipped; argv; argv_error; argv_denied_pids; scan_error; duplicate; pi_comm;
    pi_incarnation; mutate; mutate_on_call }

let detect ?(leader = leader_pid) ?(reported = pi_pid) cfg =
  Front_state_effects.For_testing.pi_foreground_macos
    ~platform:(platform cfg ()) ~leader ~reported

let accepted () =
  match detect (config ()) with
  | Some (pid, started) ->
      Alcotest.(check int) "reported Pi pid" pi_pid pid;
      Alcotest.(check bool) "positive converted start time" true (started > 0.)
  | None -> Alcotest.fail "foreground Pi was not accepted"

let rejected name cfg =
  Alcotest.(check (option (pair int (float 0.)))) name None (detect cfg)

let tests =
  [
    Alcotest.test_case "exact foreground Pi" `Quick accepted;
    Alcotest.test_case "runnable scheduling state stays valid" `Quick (fun () ->
      match detect (config ~mutate:(fun _ p -> { p with state = 'R' }) ()) with
      | Some (pid, _) -> Alcotest.(check int) "reported Pi pid" pi_pid pid
      | None -> Alcotest.fail "a live scheduling transition was refused");
    Alcotest.test_case "fractional microsecond round trips" `Quick (fun () ->
      List.iter
        (fun incarnation ->
          let cfg = config ~pi_incarnation:incarnation () in
          match detect cfg with
          | Some (pid, seconds) ->
              Alcotest.(check int) "reported Pi pid" pi_pid pid;
              Alcotest.(check bool) "seconds recover exact microseconds" true
                (Int64.of_float (Float.round (seconds *. 1_000_000.)) = incarnation)
          | None -> Alcotest.fail "round-trippable timestamp was refused")
        [ 1_797_416_082_123_457L; 1_797_416_082_499_999L;
          1_797_416_082_999_999L ]);
    Alcotest.test_case "inexact integer timestamp refused" `Quick (fun () ->
      let cfg = config ~pi_incarnation:9_007_199_254_740_992L () in
      rejected "integer precision lost" cfg);
    Alcotest.test_case "old timestamp rejected" `Quick (fun () ->
      rejected "nonpositive incarnation" (config ~pi_incarnation:0L ()));
    Alcotest.test_case "post-scan incarnation moved out of range" `Quick (fun () ->
      rejected "inexact integer incarnation"
        (config ~mutate:(fun pid p ->
           if pid = pi_pid then { p with incarnation = 9_007_199_254_740_992L } else p) ()));
    Alcotest.test_case "non-Pi" `Quick (fun () ->
      rejected "non-Pi refused"
        (config
           ~argv:[ leader_pid, [ "zsh" ]; pi_pid, [ "node"; "/tmp/other.js" ] ]
           (())));
    Alcotest.test_case "other agent" `Quick (fun () ->
      rejected "non-Pi agent refused"
        (config ~pi_comm:"claude" ()));
    Alcotest.test_case "foreign session" `Quick (fun () ->
      let cfg = config ~mutate:(fun pid p -> if pid = pi_pid then { p with sid = 303 } else p) () in
      rejected "foreign process refused" cfg);
    Alcotest.test_case "background Pi" `Quick (fun () ->
      rejected "background process refused" (config ~mutate:(fun pid p -> if pid = pi_pid then { p with pgrp = 303 } else p) ()));
    Alcotest.test_case "zombie Pi" `Quick (fun () ->
      rejected "zombie process refused"
        (config ~mutate:(fun pid p -> if pid = pi_pid then { p with state = 'Z' } else p) ()));
    Alcotest.test_case "missing leader" `Quick (fun () ->
      Alcotest.(check (option (pair int (float 0.)))) "absent leader" None
        (detect ~leader:303 (config ())));
    Alcotest.test_case "missing reported process" `Quick (fun () ->
      Alcotest.(check (option (pair int (float 0.)))) "absent reported process" None
        (detect ~reported:303 (config ())));
    Alcotest.test_case "partial scan" `Quick (fun () ->
      rejected "partial scan refused" (config ~skipped:1 ()));
    Alcotest.test_case "argv refused" `Quick (fun () ->
      rejected "unreadable argv refused" (config ~argv_error:true ()));
    Alcotest.test_case "missing argv identity" `Quick (fun () ->
      rejected "unclassified process refused"
        (config ~argv:[ leader_pid, [ "zsh" ]; pi_pid, [] ] ()));
    Alcotest.test_case "comm-only Pi with empty argv" `Quick (fun () ->
      let native = platform (config ~pi_comm:"pi" ~argv:[ leader_pid, [ "zsh" ]; pi_pid, [] ] ()) () in
      Alcotest.(check (option (pair int (float 0.)))) "comm is insufficient" None
        (Front_state_effects.For_testing.pi_foreground_macos ~platform:native
           ~leader:leader_pid ~reported:pi_pid));
    Alcotest.test_case "comm-only Pi with denied argv" `Quick (fun () ->
      let native =
        platform
          (config ~pi_comm:"pi" ~argv_denied_pids:[ pi_pid ] ())
          ()
      in
      Alcotest.(check (option (pair int (float 0.)))) "denied argv is insufficient" None
        (Front_state_effects.For_testing.pi_foreground_macos ~platform:native
           ~leader:leader_pid ~reported:pi_pid));
    Alcotest.test_case "scan error" `Quick (fun () ->
      rejected "scan error refused" (config ~scan_error:true ()));
    Alcotest.test_case "duplicate process id" `Quick (fun () ->
      rejected "duplicate pid refused" (config ~duplicate:true ()));
    Alcotest.test_case "leader incarnation changed" `Quick (fun () ->
      rejected "reused leader refused"
        (config
           ~mutate:(fun pid p ->
             if pid = leader_pid then { p with incarnation = Int64.succ p.incarnation }
             else p)
           ()));
    Alcotest.test_case "Pi incarnation changed" `Quick (fun () ->
      rejected "reused Pi refused"
        (config
           ~mutate:(fun pid p ->
             if pid = pi_pid then { p with incarnation = Int64.succ p.incarnation }
             else p)
           ()));
    Alcotest.test_case "Pi reused during argv read" `Quick (fun () ->
      rejected "reuse during command line read refused"
        (config
           ~mutate_on_call:(fun call pid p ->
             if call = 6 && pid = pi_pid then
               { p with incarnation = Int64.succ p.incarnation }
             else p)
           ()));
    Alcotest.test_case "foreground changed" `Quick (fun () ->
      rejected "changed foreground refused"
        (config
           ~mutate:(fun pid p ->
             if pid = leader_pid then { p with tpgid = 303 } else p)
           ()));
    Alcotest.test_case "direct Pi session leader" `Quick (fun () ->
      let leader = process ~comm:"node" ~tpgid:leader_pid leader_pid in
      let cfg = config () in
      let cfg =
        { cfg with
          argv =
            [ leader_pid, pi_argv; pi_pid, [ "node"; "/opt/other.js" ] ] }
      in
      let platform = platform cfg () in
      let child = process ~ppid:leader_pid ~pgrp:202 ~comm:"node" pi_pid in
      let platform =
        { platform with
          scan = (fun () -> Ok { Mesh_platform.processes = [ leader; child ]; skipped = 0 });
          process = (fun pid -> match pid with
            | 101 -> Ok leader
            | 202 -> Ok child
            | _ -> Error Mesh_platform.Not_found) }
      in
      match Front_state_effects.For_testing.pi_foreground_macos ~platform ~leader:leader_pid ~reported:leader_pid with
      | Some (pid, _) -> Alcotest.(check int) "leader pid" leader_pid pid
      | None -> Alcotest.fail "Pi session leader was not accepted");
  ]

let () = Alcotest.run "Pi foreground identity" [ ("native checks", tests) ]
