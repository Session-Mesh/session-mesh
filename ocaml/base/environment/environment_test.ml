(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Mesh_environment

let queue () =
  let read_as raw key = read ~getenv:(fun _ -> raw) key in
  List.iter (fun (raw, expected) ->
      Alcotest.(check int) "limit" expected (read_as raw queue_limit))
    [None, 1024; Some " 1 ", 1; Some "0", 1024; Some "1025", 1024];
  List.iter (fun (raw, expected) ->
      Alcotest.(check (float 0.)) "seconds" expected (read_as (Some raw) queue_timeout))
    [" 1 ", 1.; "60", 60.; "nan", 15.; "inf", 15.; "0", 15.; "61", 15.];
  let value = ref "0" in
  let getenv key =
    Alcotest.(check string) "name" "MESH_CODEX_QUEUE_WAKE" key;
    Some !value
  in
  Alcotest.(check bool) "disabled" false (read ~getenv queue_wake);
  value := " 0 ";
  Alcotest.(check bool) "reread" true (read ~getenv queue_wake)

let observation () =
  let script = ref "/entry" in
  let getenv = function
    | "MESH_PROJECT_OBSERVATION_ENTRY" -> Some !script
    | "MESH_PROJECT_OBSERVATION_RUNTIME" -> Some "/runtime"
    | _ -> assert false
  in
  let startup = observation_runtime ~getenv () in
  script := "relative";
  let check = Alcotest.(check (option (pair string string))) in
  check "startup pair" (Some ("/runtime", "/entry")) startup;
  check "next startup" None (observation_runtime ~getenv ())

let () =
  Alcotest.run "typed environment"
    ["settings", [Alcotest.test_case "queue" `Quick queue;
                  Alcotest.test_case "observation" `Quick observation]]
