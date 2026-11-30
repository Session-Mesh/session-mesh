(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The pure checks of projectartifacts.py and projectissues.py, on the vectors
   that Python answers (tests/project-reads-differential.test.ts). *)

open Mesh_project_reads
open Vec

let limit = 1 lsl 20

let queries =
  cases "pure.json" "queries" (fun c ->
      let body = expand (string_of (member "body" c)) in
      let valid =
        match Pyjson.decode_unique ~max_bytes:limit body with
        | Error _ -> false
        | Ok v -> (
            match string_of (member "kind" c) with
            | "artifacts" -> Result.is_ok (Project_artifacts.query_of_json v)
            | _ -> Result.is_ok (Project_issues.query_of_json v))
      in
      Alcotest.check json_testable "valid" (member "expect" c) (`Assoc [ ("valid", `Bool valid) ]))

let digests =
  cases "pure.json" "digests" (fun c ->
      let task = match member "task" c with `String t -> Some t | _ -> None in
      let id = Project_artifacts.source_id_of_text (string_of (member "root" c)) task in
      Alcotest.check json_testable "id" (member "expect" c) (`String id))

let refusal_json (r : Refusal.t) : Yojson.Safe.t =
  `Assoc [ ("refusal", `List [ `String (Refusal.status_string r.status); `String (Refusal.code_string r.code) ]) ]

let urls =
  cases "pure.json" "urls" (fun c ->
      let got : Yojson.Safe.t =
        match Project_issues.Repository.of_source (Yojson.Safe.from_string (expand (Yojson.Safe.to_string (member "source" c)))) with
        | Ok r ->
            `List
              [
                `String (match r.provider with Github -> "github" | Gitlab -> "gitlab");
                `String r.host;
                `String r.path;
              ]
        | Error r -> refusal_json r
        | exception Pyjson.Shape -> `String "error"
      in
      Alcotest.check json_testable "repository" (member "expect" c) got)

let rows =
  cases "pure.json" "rows" (fun c ->
      let row =
        match Pyjson.decode ~max_bytes:limit (expand (string_of (member "row" c))) with
        | Ok v -> v
        | Error _ -> Alcotest.fail "row"
      in
      let provider = match string_of (member "kind" c) with "github" -> Project_issues.Github | _ -> Gitlab in
      let repo_path = string_of (member "repo" c) in
      let repo =
        (* a repository of the given path, through its source URL *)
        let url =
          match provider with
          | Github -> "https://github.com/" ^ repo_path
          | Gitlab -> "https://gitlab.com/" ^ repo_path
        in
        match
          Project_issues.Repository.of_source
            (`Assoc [ ("kind", `String (match provider with Github -> "github" | Gitlab -> "gitlab")); ("url", `String url) ])
        with
        | Ok r -> r
        | Error _ -> Alcotest.fail ("repository " ^ repo_path)
      in
      let got : Yojson.Safe.t =
        match Project_issues.issue_of_row provider repo row with
        | Some i -> long_strings (Project_issues.issue_to_json i)
        | None -> `String "error"
      in
      Alcotest.check json_testable "issue" (member "expect" c) got)

let roots =
  let document = load "pure.json" in
  let root = tmp_root () in
  apply_fs root (section "fs" document);
  at_exit (fun () -> remove_tree root);
  cases "pure.json" "roots" (fun c ->
      let path = replace_all ~sub:"$ROOT" ~by:root (string_of (member "path" c)) in
      let got : Yojson.Safe.t =
        match Project_artifacts.Source_root.of_string path with
        | Ok r -> `Assoc [ ("ok", `String (replace_all ~sub:root ~by:"$ROOT" (r :> string))) ]
        | Error r -> refusal_json r
      in
      Alcotest.check json_testable "root" (member "expect" c) got)

(* Python's [==] on decoded JSON, which the vectors cannot carry (their numbers pass through JavaScript). *)
let pyjson =
  [
    Alcotest.test_case "equality of numbers and booleans" `Quick (fun () ->
        let eq a b = Pyjson.equal a b in
        Alcotest.(check bool) "1 == 1.0" true (eq (`Int 1) (`Float 1.0));
        Alcotest.(check bool) "1 == True" true (eq (`Int 1) (`Bool true));
        Alcotest.(check bool) "0 == False" true (eq (`Int 0) (`Bool false));
        Alcotest.(check bool) "1.0 == True" true (eq (`Float 1.0) (`Bool true));
        Alcotest.(check bool) "1 != 2" false (eq (`Int 1) (`Int 2));
        Alcotest.(check bool) "1 != '1'" false (eq (`Int 1) (`String "1"));
        Alcotest.(check bool) "None != 0" false (eq `Null (`Int 0));
        Alcotest.(check bool) "int and float are not rounded" false (eq (`Intlit "9223372036854775809") (`Float 9223372036854775808.0));
        Alcotest.(check bool) "exact large int and float" true (eq (`Intlit "9223372036854775808") (`Float 9223372036854775808.0));
        Alcotest.(check bool) "63-bit int and big int" false (eq (`Int 4611686018427387903) (`Intlit "4611686018427387904"));
        Alcotest.(check bool) "-0.0 == 0" true (eq (`Float (-0.0)) (`Int 0));
        Alcotest.(check bool) "1.5 != 1" false (eq (`Float 1.5) (`Int 1));
        Alcotest.(check bool) "big ints" true (eq (`Intlit "18446744073709551615") (`Intlit "18446744073709551615"));
        Alcotest.(check bool) "big ints differ" false (eq (`Intlit "18446744073709551615") (`Intlit "18446744073709551616"));
        Alcotest.(check bool) "object order" true (eq (`Assoc [ ("a", `Int 1); ("b", `Int 2) ]) (`Assoc [ ("b", `Float 2.); ("a", `Bool true) ]));
        Alcotest.(check bool) "object keys" false (eq (`Assoc [ ("a", `Int 1) ]) (`Assoc [ ("b", `Int 1) ]));
        Alcotest.(check bool) "list order" false (eq (`List [ `Int 1; `Int 2 ]) (`List [ `Int 2; `Int 1 ]));
        Alcotest.(check bool) "is_one" true (List.for_all Pyjson.is_one [ `Int 1; `Float 1.0; `Bool true ]);
        Alcotest.(check bool) "is_one not" false (List.exists Pyjson.is_one [ `Int 0; `Float 1.5; `String "1"; `Null; `Bool false ]));
    Alcotest.test_case "truth values" `Quick (fun () ->
        let falsy = [ `Null; `Bool false; `Int 0; `Float 0.; `String ""; `List []; `Assoc [] ] in
        let truthy = [ `Bool true; `Int 3; `Float 0.5; `String "x"; `List [ `Null ]; `Assoc [ ("a", `Null) ]; `Intlit "18446744073709551616" ] in
        Alcotest.(check bool) "falsy" true (not (List.exists Pyjson.truthy falsy));
        Alcotest.(check bool) "truthy" true (List.for_all Pyjson.truthy truthy));
    Alcotest.test_case "the wire of a reply" `Quick (fun () ->
        (* ensure_ascii=False: control characters escaped, DEL and non-ASCII kept *)
        Alcotest.(check string) "wire" "{\"a\":[\"\\u0001\\u001f\x7f\",\"\\\"\\\\\",\"é😀\"],\"b\":1.5}"
          (Pyjson.wire (`Assoc [ ("a", `List [ `String "\x01\x1f\x7f"; `String "\"\\"; `String "é😀" ]); ("b", `Float 1.5) ])));
  ]

let leading =
  [
    Alcotest.test_case "leading control characters and spaces of a URL are removed (Python 3.12.4 and later)" `Quick (fun () ->
        List.iter
          (fun prefix ->
            match Project_issues.Repository.of_source (`Assoc [ ("kind", `String "github"); ("url", `String (prefix ^ "https://github.com/a/b")) ]) with
            | Ok r -> Alcotest.(check string) "path" "a/b" r.path
            | Error _ -> Alcotest.fail "refused")
          [ " "; "\t"; "\001"; "\n \r" ]);
  ]

let () =
  Alcotest.run "pure"
    [ ("queries", queries); ("digests", digests); ("urls", urls); ("rows", rows); ("roots", roots); ("pyjson", pyjson); ("url", leading) ]
