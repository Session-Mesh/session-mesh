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

let () =
  Alcotest.run "pure"
    [ ("queries", queries); ("digests", digests); ("urls", urls); ("rows", rows); ("roots", roots) ]
