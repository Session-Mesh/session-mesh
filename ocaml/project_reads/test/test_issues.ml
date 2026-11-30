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

let () = Alcotest.run "issues" [ ("scenarios", scenarios); ("iso", iso) ]
