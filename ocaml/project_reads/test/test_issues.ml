(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The issue reader against scripted hosts and providers. *)

open Mesh_project_reads
open Vec

let run_scenario ~default_fs c : Yojson.Safe.t =
  let root = tmp_root () in
  Fun.protect ~finally:(fun () -> remove_tree root) @@ fun () ->
  let bins =
    List.map
      (fun name ->
        `Assoc [ ("path", `String ("bin/" ^ name)); ("kind", `String "file"); ("text", `String "#!/bin/sh\n"); ("mode", `String "755") ])
      (match member "bins" c with `List l -> List.map string_of l | _ -> [])
  in
  apply_fs root ((match member "fs" c with `List l -> l | _ -> default_fs) @ bins);
  let s = Scenario.make root in
  let request =
    match member "query" c with
    | `Assoc q ->
        let base = List.map (fun (k, v) -> if k = "source_id" then (k, `String "forge") else (k, v)) Scenario.ctx in
        `Assoc (List.filter (fun (k, _) -> k <> "kind" && not (List.mem_assoc k q)) (base @ [ ("page", `Int 1) ]) @ List.filter (fun (k, _) -> k <> "kind") q)
    | _ -> failwith "query"
  in
  let steps = ref (match member "host_seq" c with `List l -> l | _ -> []) in
  let script = ref (match member "cli" c with `List l -> l | _ -> []) in
  let host_calls = ref [] and cli_calls = ref [] in
  let host body =
    let target = member "settings" body in
    host_calls := target :: !host_calls;
    let step = match !steps with x :: rest -> steps := rest; x | [] -> `Null in
    match member "http" step with
    | `String text -> Error { Project_native.http_status = 503; text }
    | _ ->
        let source = match member "by_source" step with `Null -> member "source" c | x -> x in
        let case = `Assoc [ ("by_kind", match member "by_kind" c with `Null -> `Assoc [ ("source", `Assoc [ ("kind", `String "source"); ("source", source) ]) ] | x -> x) ] in
        let step =
          match member "by_source" step with
          | `Null -> step
          | x -> (match step with `Assoc l -> `Assoc (("by_kind_source", `Assoc [ ("kind", `String "source"); ("source", x) ]) :: l) | _ -> step)
        in
        Ok (Scenario.host_reply case s ~request ~target ~step ~defaults:[])
  in
  let cli = Scenario.cli ~command:true s ~root ~script ~cli_calls in
  Eio_main.run @@ fun env ->
  let reader =
    Project_issues.create ~host ~cli
      ~getenv:(function "PATH" -> Some (Filename.concat root "bin") | _ -> None)
      ~clock:(Eio.Stdenv.clock env) ~now:(fun () -> 1_700_000_000.123456) ()
  in
  let disconnected = if member "closed" c = `Bool true then Some (fun () -> true) else None in
  let q = match Project_issues.query_of_json request with Ok q -> q | Error _ -> Alcotest.fail "scenario query" in
  let outcome = Project_issues.request reader q ~disconnected in
  let reply, http =
    match outcome with
    | Http_error e -> (`Null, `List [ `Int e.http_status; `String e.text ])
    | outcome ->
        (Scenario.iso_normal (long_strings (Scenario.normal s (Project_issues.reply q outcome))), `Null)
  in
  `Assoc
    [
      ("reply", reply);
      ("http", http);
      ("host_calls", `List (List.rev !host_calls));
      ("cli_calls", `List (List.rev !cli_calls));
      ("left_over", `Assoc [ ("host", `Int (List.length !steps)); ("cli", `Int (List.length !script)) ]);
    ]

let scenarios =
  let document = load "issues.json" in
  let default_fs = match member "fs" document with `List l -> l | _ -> [] in
  cases "issues.json" "scenarios" (fun c ->
      Alcotest.check json_testable "scenario" (member "expect" c) (run_scenario ~default_fs c))

let iso =
  [
    Alcotest.test_case "isoformat" `Quick (fun () ->
        let check seconds expected =
          Alcotest.(check string) expected expected (Project_issues.iso_utc seconds)
        in
        check 0. "1970-01-01T00:00:00+00:00";
        check 1_700_000_000.5 "2023-11-14T22:13:20.500000+00:00";
        check 1_700_000_000.123456 "2023-11-14T22:13:20.123456+00:00";
        check 1_764_460_800. "2025-11-30T00:00:00+00:00");
  ]

let live_reader () =
  let root = tmp_root () in
  Fun.protect ~finally:(fun () -> remove_tree root) @@ fun () ->
  apply_fs root
    [
      `Assoc
        [ ("path", `String "bin/gh"); ("kind", `String "file");
          ("text", `String "#!/bin/sh\nexit 1\n"); ("mode", `String "755") ];
    ];
  let bin = Filename.concat root "bin" in
  let scenario = Scenario.make root in
  let source =
    `Assoc
      [ ("id", `String "forge"); ("kind", `String "github");
        ("url", `String "https://github.com/example/project/issues") ]
  in
  let case = `Assoc [ ("by_kind", `Assoc [ ("source", `Assoc [ ("kind", `String "source"); ("source", source) ]) ]) ] in
  let request =
    Scenario.request_of scenario
      (`Assoc [ ("query", `Assoc [ ("source_id", `String "forge"); ("page", `Int 1) ]) ])
  in
  let query =
    match Project_issues.query_of_json request with
    | Ok q -> q
    | Error _ -> Alcotest.fail "valid issue query"
  in
  let host body =
    let target = member "settings" body in
    Ok (Scenario.host_reply case scenario ~request ~target ~step:`Null ~defaults:[])
  in
  Eio_mock.Backend.run_full @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let entered = Eio.Stream.create 2 in
  let release, release_others = Eio.Promise.create () in
  let started = ref 0 and drained = ref [] in
  let cli =
    {
      Cli_runner.run =
        (fun ~allow_list ~executable _ ->
          Alcotest.(check bool) "issues permit an array reply" true allow_list;
          Alcotest.(check (option string)) "declared provider CLI" (Some (Filename.concat bin "gh")) executable;
          incr started;
          let call = !started in
          Fun.protect ~finally:(fun () -> drained := call :: !drained) @@ fun () ->
          Eio.Stream.add entered call;
          Eio.Promise.await release;
          Ok (`List []));
    }
  in
  let reader =
    Project_issues.create ~host ~cli ~clock:(env#clock) ~now:(fun () -> 1_700_000_000.)
      ~getenv:(function "PATH" -> Some bin | _ -> None) ()
  in
  let read ?disconnected () = Project_issues.request reader query ~disconnected in
  let check field label expected outcome =
    Alcotest.check json_testable label expected (member field (Project_issues.reply query outcome))
  in
  let disconnect_first = ref false in
  let first = Eio.Fiber.fork_promise ~sw (read ~disconnected:(fun () -> !disconnect_first)) in
  let second = Eio.Fiber.fork_promise ~sw (fun () -> read ()) in
  Alcotest.(check (list int)) "two provider operations started" [ 1; 2 ]
    (List.init 2 (fun _ -> Eio.Stream.take entered));
  let busy = read () in
  check "code" "third reader refused" (`String "issue-reader-busy") busy;
  Alcotest.(check bool) "busy reply contains no data" false (Scenario.has "issues" (Project_issues.reply query busy));
  Alcotest.(check int) "no third provider operation" 2 !started;
  disconnect_first := true;
  let cancelled = Eio.Promise.await_exn first in
  check "status" "disconnected client gets cancelled" (`String "cancelled") cancelled;
  check "code" "cancellation reason" (`String "issue-reader-disconnected") cancelled;
  Alcotest.(check (list int)) "cancelled provider drained before reply" [ 1 ] !drained;
  let replacement = Eio.Fiber.fork_promise ~sw (fun () -> read ()) in
  Alcotest.(check int) "cancelled read releases its slot" 3 (Eio.Stream.take entered);
  check "code" "the other slot was still held" (`String "issue-reader-busy") (read ());
  Eio.Promise.resolve release_others ();
  List.iter
    (fun pending -> check "status" "remaining provider replied" (`String "ok") (Eio.Promise.await_exn pending))
    [ second; replacement ];
  Alcotest.(check (list int)) "all provider operations settled" [ 1; 2; 3 ] (List.sort Int.compare !drained)

let () =
  Alcotest.run "issues"
    [ ("scenarios", scenarios); ("iso", iso);
      ("reader", [ Alcotest.test_case "bounded requests and disconnect drainage" `Quick live_reader ]) ]
