(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The artifact reader against scripted hosts and producers, and the route. *)

open Mesh_project_reads
open Vec

let run_scenario ~default_fs c : Yojson.Safe.t =
  let root = tmp_root () in
  Fun.protect ~finally:(fun () -> remove_tree root) @@ fun () ->
  apply_fs root (match member "fs" c with `List l -> l | _ -> default_fs);
  let s = Scenario.make root in
  let request = Scenario.request_of s c in
  let steps = ref (match member "host_seq" c with `List l -> l | _ -> []) in
  let script = ref (match member "cli" c with `List l -> l | _ -> []) in
  let host_calls = ref [] and cli_calls = ref [] in
  let selector = Scenario.subst s (member "selector" c) in
  let hang = member "hang" c = `Bool true in
  let host (body : Yojson.Safe.t) : (Yojson.Safe.t, Project_native.host_error) result =
    let target = member "settings" body in
    host_calls := target :: !host_calls;
    let step = match !steps with x :: rest -> steps := rest; x | [] -> `Null in
    if hang then Eio.Fiber.await_cancel ()
    else
      match member "http" step with
      | `String text -> Error { Project_native.http_status = 503; text }
      | _ -> Ok (Scenario.host_reply c s ~request ~target ~step ~defaults:(Scenario.defaults selector))
  in
  let cli = Scenario.cli s ~root ~script ~cli_calls in
  Eio_main.run @@ fun env ->
  let deadline = match member "deadline" c with `Float f -> Some f | `Int i -> Some (float_of_int i) | _ -> None in
  let reader =
    Project_artifacts.create ~host ~cli ~getenv:(Scenario.getenv_of c) ~clock:(Eio.Stdenv.clock env) ?deadline ()
  in
  let disconnected = if member "closed" c = `Bool true then Some (fun () -> true) else None in
  let q = match Project_artifacts.query_of_json request with Ok q -> q | Error _ -> Alcotest.fail "scenario query" in
  let outcome = Project_artifacts.request reader q ~disconnected in
  let reply, http =
    match outcome with
    | Http_error e -> (`Null, `List [ `Int e.http_status; `String e.text ])
    | outcome -> (long_strings (Scenario.normal s (Project_artifacts.reply q outcome)), `Null)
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
  let document = load "artifacts.json" in
  let default_fs = match member "fs" document with `List l -> l | _ -> [] in
  cases "artifacts.json" "scenarios" (fun c ->
      Alcotest.check json_testable "scenario" (member "expect" c) (run_scenario ~default_fs c))

let bounded_reader () =
  let query =
    match Project_artifacts.query_of_json (`Assoc (("kind", `String "artifact-list") :: Scenario.ctx)) with
    | Ok query -> query
    | Error _ -> Alcotest.fail "artifact query"
  in
  Eio_mock.Backend.run_full @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let entered = Eio.Stream.create 4 in
  let started = ref 0 and settled = ref [] in
  let host _ =
    incr started;
    let call = !started in
    Fun.protect ~finally:(fun () -> settled := call :: !settled) @@ fun () ->
    Eio.Stream.add entered call;
    Eio.Fiber.await_cancel ()
  in
  let cli = { Cli_runner.run = (fun ~allow_list:_ ~executable:_ _ -> Alcotest.fail "blocked host reached the producer") } in
  let reader = Project_artifacts.create ~host ~cli ~clock:(env#clock) ~getenv:(fun _ -> None) () in
  let read () = Project_artifacts.request reader query ~disconnected:None in
  let start () =
    let ready, resolve = Eio.Promise.create () in
    let done_ =
      Eio.Fiber.fork_promise ~sw (fun () ->
          match Eio.Cancel.sub (fun ctx ->
              Eio.Promise.resolve resolve ctx;
              read ()) with
          | _ -> false
          | exception Eio.Cancel.Cancelled Exit -> true)
    in
    (Eio.Promise.await ready, done_)
  in
  let hold_and_cancel first second =
    let first_call = start () in
    let second_call = start () in
    let calls =
      match Eio.Time.with_timeout (env#clock) 1. (fun () -> Ok (List.init 2 (fun _ -> Eio.Stream.take entered))) with
      | Ok calls -> calls
      | Error `Timeout -> Alcotest.fail "two operations did not enter"
    in
    Alcotest.(check (list int)) "two operations entered" [ first; second ] calls;
    let reply = Project_artifacts.reply query (read ()) in
    Alcotest.check json_testable "third request busy" (`String "busy") (member "status" reply);
    Alcotest.check json_testable "capacity reason" (`String "reader-capacity") (member "code" reply);
    Alcotest.(check bool) "busy reply contains no artifact" false (Scenario.has "artifact" reply);
    Alcotest.(check int) "no third operation" second !started;
    let pending = [ first_call; second_call ] in
    List.iter (fun (ctx, _) -> Eio.Cancel.cancel ctx Exit) pending;
    List.iter
      (fun (_, done_) -> Alcotest.(check bool) "external cancellation propagated" true (Eio.Promise.await_exn done_))
      pending
  in
  hold_and_cancel 1 2;
  Alcotest.(check (list int)) "both operations settled" [ 1; 2 ] (List.sort Int.compare !settled);
  hold_and_cancel 3 4;
  Alcotest.(check (list int)) "both slots reusable and drained" [ 1; 2; 3; 4 ] (List.sort Int.compare !settled)

let () =
  Alcotest.run "artifacts"
    [ ("scenarios", scenarios); ("reader", [ Alcotest.test_case "bounded requests and external cancellation" `Quick bounded_reader ]) ]
