(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The real runner of public programs against the vectors Python answers, and
   the process-group guarantees that Python's tests check. *)

open Mesh_project_reads
open Vec

let outcome_json = function
  | Ok v -> `Assoc [ ("ok", long_strings v) ]
  | Error (r : Refusal.t) ->
      `Assoc [ ("refusal", `List [ `String (Refusal.status_string r.status); `String (Refusal.code_string r.code) ]) ]

let with_root f =
  let root = tmp_root () in
  Fun.protect ~finally:(fun () -> remove_tree root) (fun () -> f root)

let run_case ~mgr root i c =
  let script = Filename.concat root (Printf.sprintf "case%d.sh" i) in
  write_file script ("#!/bin/sh\n" ^ string_of (member "script" c) ^ "\n");
  Unix.chmod script 0o755;
  let args = match member "args" c with `List l -> List.map string_of l | _ -> [] in
  let allow_list = member "allow_list" c = `Bool true in
  (Cli_runner.process ~mgr).run ~allow_list ~executable:(Some script) args |> outcome_json

let programs =
  cases "runner.json" "cases" (fun c ->
      Eio_main.run @@ fun env ->
      let mgr = Eio.Stdenv.process_mgr env in
      with_root (fun root -> Alcotest.check json_testable "outcome" (member "expect" c) (run_case ~mgr root 0 c)))

let executables =
  cases "runner.json" "raws" (fun c ->
      Eio_main.run @@ fun env ->
      let mgr = Eio.Stdenv.process_mgr env in
      with_root (fun root ->
          mkdir_p (Filename.concat root "bin");
          write_file (Filename.concat root "plain") "#!/bin/sh\nprintf '{}'\n";
          write_file (Filename.concat root "noshebang") "printf '{}'\n";
          Unix.chmod (Filename.concat root "noshebang") 0o755;
          let executable =
            match member "executable" c with `String e -> Some (replace_all ~sub:"$ROOT" ~by:root e) | _ -> None
          in
          let got = (Cli_runner.process ~mgr).run ~allow_list:false ~executable [] |> outcome_json in
          Alcotest.check json_testable "outcome" (member "expect" c) got))

let alive pid = try Unix.kill pid 0; true with Unix.Unix_error _ -> false

let group =
  [
    Alcotest.test_case "the group of a program is killed with it" `Quick (fun () ->
        Eio_main.run @@ fun env ->
        let mgr = Eio.Stdenv.process_mgr env in
        with_root (fun root ->
            let pidfile = Filename.concat root "pid" in
            let script = Filename.concat root "run.sh" in
            write_file script
              (Printf.sprintf "#!/bin/sh\n(sleep 30 >/dev/null 2>&1 & echo $! > %s)\nprintf '{\"a\":1}'\n" pidfile);
            Unix.chmod script 0o755;
            let result = (Cli_runner.process ~mgr).run ~allow_list:false ~executable:(Some script) [] in
            Alcotest.(check bool) "ok" true (Result.is_ok result);
            let pid = int_of_string (String.trim (In_channel.with_open_bin pidfile In_channel.input_all)) in
            (* the orphan may await its reaping by init, but it is not running *)
            let rec wait n =
              let state =
                try
                  let stat = In_channel.with_open_bin (Printf.sprintf "/proc/%d/stat" pid) In_channel.input_all in
                  Some stat.[String.rindex stat ')' + 2]
                with Sys_error _ -> None
              in
              match state with
              | None | Some 'Z' -> true
              | Some _ -> n > 0 && (Unix.sleepf 0.01; wait (n - 1))
            in
            Alcotest.(check bool) "descendant gone" true (wait 200)));
    Alcotest.test_case "cancellation kills the program and settles" `Quick (fun () ->
        Eio_main.run @@ fun env ->
        let mgr = Eio.Stdenv.process_mgr env and clock = Eio.Stdenv.clock env in
        with_root (fun root ->
            let pidfile = Filename.concat root "pid" and script = Filename.concat root "wait.sh" in
            write_file script
              "#!/bin/sh\necho $$ > \"$1.tmp\" && mv \"$1.tmp\" \"$1\" || exit 1\nexec sleep 60\n";
            Unix.chmod script 0o755;
            (* Start the cancellation interval only once the child has published
               its full PID. Process startup can take longer on a busy host. *)
            let rec wait_started () =
              if Sys.file_exists pidfile then
                int_of_string (String.trim (In_channel.with_open_bin pidfile In_channel.input_all))
              else (Eio.Time.sleep clock 0.01; wait_started ())
            in
            let pid =
              Eio.Fiber.first
                (fun () ->
                  ignore ((Cli_runner.process ~mgr).run ~allow_list:false ~executable:(Some script) [ pidfile ]);
                  Alcotest.fail "the program should still run")
                (fun () ->
                  let pid = Eio.Time.with_timeout_exn clock 5. wait_started in
                  Eio.Time.sleep clock 0.3;
                  pid)
            in
            Alcotest.(check bool) "program gone" false (alive pid)));
  ]

let which =
  [
    Alcotest.test_case "which" `Quick (fun () ->
        with_root (fun root ->
            let bin = Filename.concat root "bin" and other = Filename.concat root "other" in
            write_file (Filename.concat bin "gh") "#!/bin/sh\n";
            Unix.chmod (Filename.concat bin "gh") 0o755;
            write_file (Filename.concat other "gh") "#!/bin/sh\n";
            Unix.chmod (Filename.concat other "gh") 0o755;
            write_file (Filename.concat bin "plain") "x";
            mkdir_p (Filename.concat bin "dir");
            let path = Some (bin ^ ":" ^ other) in
            Alcotest.(check (option string)) "first" (Some (Filename.concat bin "gh")) (Cli_runner.which ~path "gh");
            Alcotest.(check (option string)) "not executable" None (Cli_runner.which ~path "plain");
            Alcotest.(check (option string)) "directory" None (Cli_runner.which ~path "dir");
            Alcotest.(check (option string)) "missing" None (Cli_runner.which ~path "glab");
            Alcotest.(check (option string)) "empty entry is the working directory" None (Cli_runner.which ~path:(Some "") "gh-not-here")));
  ]

let () = Alcotest.run "runner" [ ("programs", programs); ("executables", executables); ("group", group); ("which", which) ]
