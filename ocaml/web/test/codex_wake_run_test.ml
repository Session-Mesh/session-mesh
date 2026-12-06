(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* One [codex queue] run of the Codex queue wake (Codex_wake.run_queue), with a
   fake [codex] (a shell script): a clean exit is a run, a failing exit is not;
   a writer that never ends is killed at the time limit and the run returns
   at once, without waiting for the 2 s bound that follows the kill; an output
   over the limit is killed long before the time limit. *)

let thread = "0cb916db-26aa-40f2-86b5-1ba81b225fd2"

let with_codex body f =
  let dir = Filename.temp_dir "codex-wake-run-" "" in
  let binary = Filename.concat dir "codex" in
  let pid_file = Filename.concat dir "pid" in
  Out_channel.with_open_bin binary (fun oc ->
      Printf.fprintf oc "#!/bin/sh\necho $$ > '%s'\n%s\n" pid_file body);
  Unix.chmod binary 0o700;
  Fun.protect
    ~finally:(fun () ->
      List.iter (fun n -> try Sys.remove (Filename.concat dir n) with Sys_error _ -> ()) (Array.to_list (Sys.readdir dir));
      Unix.rmdir dir)
    (fun () -> f ~binary ~pid_file)

let run ?(timeout = 5.) binary =
  let begun = Unix.gettimeofday () in
  let ok = Codex_wake.run_queue ~timeout ~binary ~thread ~environment:[ ("PATH", "/usr/bin:/bin") ] in
  (ok, Unix.gettimeofday () -. begun)

(* the run's process is gone (killed and reaped), not left running *)
let gone pid_file =
  let pid = int_of_string (String.trim (In_channel.with_open_bin pid_file In_channel.input_all)) in
  match Unix.kill pid 0 with () -> false | exception Unix.Unix_error (Unix.ESRCH, _, _) -> true

let test_exit_status () =
  with_codex "exit 0" (fun ~binary ~pid_file:_ ->
      Alcotest.(check bool) "exit 0 is a run" true (fst (run binary)));
  with_codex "exit 3" (fun ~binary ~pid_file:_ ->
      Alcotest.(check bool) "another exit is not" false (fst (run binary)))

let test_runaway_writer () =
  (* writes forever, slowly: only the time limit stops it *)
  with_codex "while :; do echo y; sleep 0.05; done" (fun ~binary ~pid_file ->
      let ok, took = run ~timeout:1. binary in
      Alcotest.(check bool) "not a run" false ok;
      Alcotest.(check bool) (Printf.sprintf "the time limit stopped it (%.2f s)" took) true (took >= 1.);
      Alcotest.(check bool) (Printf.sprintf "returned at once after the kill (%.2f s)" took) true (took < 2.);
      Alcotest.(check bool) "the writer is gone" true (gone pid_file))

let test_output_over_the_limit () =
  (* writes as fast as it can: the output limit stops it, not the 5 s time limit *)
  with_codex "exec yes" (fun ~binary ~pid_file ->
      let ok, took = run ~timeout:5. binary in
      Alcotest.(check bool) "not a run" false ok;
      Alcotest.(check bool) (Printf.sprintf "killed long before the time limit (%.2f s)" took) true (took < 4.);
      Alcotest.(check bool) "the writer is gone" true (gone pid_file))

let () =
  Alcotest.run "codex_wake_run"
    [
      ( "codex queue run",
        [
          ("exit status", `Quick, test_exit_status);
          ("a runaway writer", `Quick, test_runaway_writer);
          ("an output over the limit", `Quick, test_output_over_the_limit);
        ] );
    ]
