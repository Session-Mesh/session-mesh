(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Mesh_forge_reads

let ok = function Ok x -> x | Error _ -> Alcotest.fail "expected complete snapshot"
let check = Alcotest.(check (list string))

let fixture routes ~meth ~url ~headers:_ ~body =
  Alcotest.(check string) "read" "GET" meth;
  Alcotest.(check bool) "no request body" true (body = None);
  match List.assoc_opt url routes with
  | Some response -> response
  | None -> Alcotest.fail ("unexpected URL: " ^ url)

let read ~base target routes =
  read target ~token:"fixture" (fixture (List.map (fun (p, body) -> (base ^ p, body)) routes))

let singleton url identity snapshot =
  match snapshot.events with
  | [ event ] ->
      Alcotest.(check string) "identity" identity (event.stream ^ ":" ^ event.id);
      Alcotest.(check string) "canonical link" url event.url
  | _ -> Alcotest.fail "expected one event"

let page path = path ^ "?per_page=100&page=1"

let signal stream snapshot =
  List.assoc_opt stream snapshot.signals
  |> Option.map (List.map (fun (sample : Mesh_forge_signals.sample) -> sample.id, sample.value))

let test_github () =
  let target = Option.get (github ~host:"github.com" ~owner:"test" ~repo:"project" 7) in
  let base = "https://api.github.com/repos/test/project" in
  let closed_with_merge = {|{"id":25,"event":"closed","created_at":"2026-01-01T10:03:00Z"}|} in
  let issue_events =
    List.init 96 (fun _ -> {|{"event":"labeled"}|})
    @ [
        {|{"id":22,"event":"closed","created_at":"2026-01-01T10:03:00Z"}|};
        {|{"id":23,"event":"reopened","created_at":"2026-01-01T10:03:00Z"}|};
        {|{"id":24,"event":"merged","created_at":"2026-01-01T10:03:00Z"}|};
        closed_with_merge;
      ]
  in
  let routes =
    [
      ("/pulls/7", Ok {|{"state":"closed","merged":true,"title":"<draft>","html_url":"https://other.invalid","base":{"ref":"main","repo":{"id":501}},"head":{"sha":"a123456789012345678901234567890123456789"}}|});
      (page "/issues/7/comments", Ok {|[{"id":11,"created_at":"2026-01-01T10:00:00Z","html_url":"http://other.example/"}]|});
      (page "/pulls/7/comments", Ok {|[{"id":11,"created_at":"2026-01-01T11:00:00+01:00"}]|});
      (page "/pulls/7/reviews", Ok {|[{"id":11,"state":"COMMENTED","body":"comment","submitted_at":"2026-01-01T10:00:00Z"},{"id":12,"state":"APPROVED","body":"","submitted_at":"2026-01-01T11:00:00Z"}]|});
      ("/actions/runs?head_sha=a123456789012345678901234567890123456789&per_page=100&page=1",
        Ok {|{"total_count":3,"workflow_runs":[
          {"id":71,"head_sha":"a123456789012345678901234567890123456789","event":"pull_request",
           "pull_requests":[{"number":7,"base":{"repo":{"id":501}}}],"run_attempt":2,
           "status":"completed","conclusion":"success"},
          {"id":72,"head_sha":"a123456789012345678901234567890123456789","event":"push",
           "pull_requests":[],"status":"in_progress","conclusion":null},
          {"id":73,"head_sha":"a123456789012345678901234567890123456789","event":"pull_request",
           "pull_requests":[{"number":7,"base":{"repo":{"id":502}}}],"status":"completed","conclusion":"failure"}]}|});
      (page "/issues/7/events", Ok ("[" ^ String.concat "," issue_events ^ "]"));
      ("/issues/7/events?per_page=100&page=2", Ok ("[" ^ closed_with_merge ^ "]"));
    ]
  in
  let snapshot = ok (read ~base target routes) in
  let check_samples = Alcotest.(check (option (list (pair string string)))) in
  check_samples "quiet approval has a distinct review identity" (Some [ "12", "approved" ])
    (signal Mesh_forge_signals.Github_approvals snapshot);
  check_samples "includes matching PR and head push runs with attempts"
    (Some [ "71", "2:success"; "72", "1:pending" ]) (signal Github_workflows snapshot);
  check_samples "target branch" (Some [ "target", "main" ]) (signal Target snapshot);
  let failed_checks =
    ok (read ~base target
          (("/actions/runs?head_sha=a123456789012345678901234567890123456789&per_page=100&page=1",
            Ok {|{"total_count":2,"workflow_runs":[]}|}) :: routes))
  in
  check_samples "incomplete workflow runs are unavailable" None (signal Github_workflows failed_checks);
  Alcotest.(check bool) "failed optional read preserves existing events" true
    (snapshot.events = failed_checks.events);
  Alcotest.(check (option string)) "PR title" (Some "<draft>") snapshot.title;
  Alcotest.(check (pair string string)) "PR destination" ("test/project #7", "https://github.com/test/project/pull/7") (display target);
  check "stable and separate IDs"
    [ "issue-comment:11"; "review:11"; "review-comment:11"; "issue-event:22";
      "issue-event:23"; "issue-event:24" ]
    (List.map (fun e -> e.stream ^ ":" ^ e.id) snapshot.events);
  let e = List.hd snapshot.events in
  singleton "https://github.com/test/project/pull/7#issuecomment-11" "issue-comment:11"
    { snapshot with events = [ e ] };
  (match Mesh_forge_notices.occurrences { snapshot with events = [ e ] } with
  | [ { Mesh_watch_store.key = "issue-comment:11"; text } ] ->
      Alcotest.(check string) "notification only carries the canonical link"
        "New comment: https://github.com/test/project/pull/7#issuecomment-11" text
  | _ -> Alcotest.fail "notification changed identity");
  let fail_path = page "/pulls/7/comments" in
  match read ~base target ((fail_path, Error "fixture secret") :: routes) with
  | Error Failed_read -> ()
  | _ -> Alcotest.fail "partial snapshot or unsanitized failure"

let test_gitlab () =
  let target = Option.get (gitlab ~host:"gitlab.com" ~project:"group/sub/project" 3) in
  let base = "https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject" in
  let notes =
    {|{"notes":[{"id":4,"system":false,"created_at":"2026-01-01T10:00:00Z"},{"id":8,"system":true}]}|}
  in
  let first_page = "[" ^ String.concat "," (List.init 100 (fun _ -> notes)) ^ "]" in
  let second = "/merge_requests/3/discussions?per_page=100&page=2" in
  let routes =
      [
        ("/merge_requests/3", Ok {|{"state":"opened","title":"A nested MR","target_branch":"main","sha":"b123456789012345678901234567890123456789"}|});
        (page "/merge_requests/3/discussions", Ok first_page);
        (second, Ok ("[" ^ notes ^ {|,{"notes":[{"id":42,"system":false,"created_at":"2026-01-01T10:03:00Z"}]}]|}));
        (page "/merge_requests/3/resource_state_events", Ok {|[
          {"id":5,"state":"closed","created_at":"2026-01-01T10:01:00Z"},
          {"id":6,"state":"reopened","created_at":"2026-01-01T10:02:00Z"}]|});
        ("/merge_requests/3/approvals", Error "Fixture does not have approval visibility");
        (page "/merge_requests/3/pipelines", Ok {|[{"id":8,"status":"failed"},{"id":9,"status":"manual"}]|});
      ]
  in
  (match read ~base target ((second, Error "failed second page") :: routes) with
  | Error Failed_read -> ()
  | _ -> Alcotest.fail "second page failure produced a partial snapshot");
  let snapshot = read ~base target routes |> ok in
  let check_samples = Alcotest.(check (option (list (pair string string)))) in
  check_samples "unavailable approvals preserve a missing snapshot" None
    (signal Gitlab_approvals snapshot);
  check_samples "pipeline result and outstanding pipeline"
    (Some [ "8", "failed"; "9", "pending" ]) (signal Gitlab_pipelines snapshot);
  let approved =
    read ~base target
      (("/merge_requests/3/approvals",
        Ok {|{"approved_by":[{"user":{"id":10},"approved_at":"2026-01-01T10:00:00Z"}]}|})
       :: routes)
    |> ok
  in
  check_samples "GitLab approval uses the approver ID and time"
    (Some [ "10", "2026-01-01T10:00:00.000000Z" ]) (signal Gitlab_approvals approved);
  Alcotest.(check (option string)) "MR title" (Some "A nested MR") snapshot.title;
  Alcotest.(check (pair string string)) "MR destination" ("group/sub/project #3", "https://gitlab.com/group/sub/project/-/merge_requests/3") (display target);
  check "stable IDs across pages"
    [ "mr-note:4"; "mr-state:5"; "mr-state:6"; "mr-note:42" ]
    (List.map (fun e -> e.stream ^ ":" ^ e.id) snapshot.events);
  singleton "https://gitlab.com/group/sub/project/-/merge_requests/3#note_4" "mr-note:4"
    { snapshot with events = [ List.hd snapshot.events ] }

let test_issue github_forge () =
  let target, base, comments, transitions, state, link, note =
    if github_forge then
      (Option.get (github ~object_kind:Issue ~host:"github.com" ~owner:"team" ~repo:"repo" 7),
       "https://api.github.com/repos/team/repo", "/comments", "/events", "open",
       "https://github.com/team/repo/issues/7", "#issuecomment-1")
    else
      (Option.get (gitlab ~object_kind:Issue ~host:"gitlab.com" ~project:"group/repo" 7),
       "https://gitlab.com/api/v4/projects/group%2Frepo", "/notes", "/resource_state_events", "opened",
       "https://gitlab.com/group/repo/-/issues/7", "#note_1") in
  let issue = "/issues/7" in
  let state_key = if github_forge then "event" else "state" in
  let number_key = if github_forge then "number" else "iid" in
  let routes = [ issue, Ok (Printf.sprintf {|{%S:7,"state":%S,"title":"Issue"}|} number_key state);
    page (issue ^ comments), Ok {|[{"id":1,"system":false,"created_at":"2026-01-01T10:00:00Z"}]|};
    page (issue ^ transitions), Ok (Printf.sprintf {|[{"id":2,%S:"closed","created_at":"2026-01-01T11:00:00Z"}]|} state_key) ] in
  let snapshot = read ~base target routes |> ok in
  Alcotest.(check string) "canonical issue" link (snd (display target));
  check "comments and state events" [ "New comment: " ^ link ^ note; "Issue closed: " ^ link ]
    (List.map (fun (item : Mesh_watch_store.occurrence) -> item.text) (Mesh_forge_notices.occurrences snapshot));
  Alcotest.(check bool) "failed comment page fails snapshot" true
    (read ~base target ((page (issue ^ comments), Error "failed") :: routes) = Error Failed_read)

let test_pipeline github_forge () =
  let target, base, path, body, expected, message = if github_forge then
    (Option.get (github ~object_kind:Pipeline ~host:"github.com" ~owner:"team" ~repo:"repo" 7),
      "https://api.github.com/repos/team/repo", "/actions/runs/7",
      {|{"id":7,"run_attempt":2,"status":"completed","conclusion":"success"}|},
      "2:completed:success", "Workflow run attempt 2 success")
  else
    (Option.get (gitlab ~object_kind:Pipeline ~host:"gitlab.com" ~project:"group/repo" 7),
      "https://gitlab.com/api/v4/projects/group%2Frepo", "/pipelines/7",
      {|{"id":7,"status":"running"}|}, "running", "Pipeline running") in
  let snapshot = read ~base target [ path, Ok body ] |> ok in
  let samples = List.assoc Mesh_forge_signals.Standalone_ci snapshot.signals in
  Alcotest.(check (list (pair string (option string)))) "status and notice"
    [ expected, Some (message ^ ": " ^ snd (display target)) ]
    (List.map (fun (sample : Mesh_forge_signals.sample) -> sample.value, sample.message) samples);
  Alcotest.(check bool) "wrong ID fails poll" true
    (read ~base target [ path, Ok {|{"id":8,"status":"running"}|} ] = Error Invalid_response)

let bad_target () =
  Alcotest.(check bool) "refuse user info in forge host" true
    (github ~host:"api.github.com@other.example" ~owner:"test" ~repo:"project" 1 = None);
  Alcotest.(check bool) "refuse parent path component" true
    (gitlab ~host:"gitlab.com" ~project:"group/../project" 1 = None)

let () =
  Alcotest.run "Forge watch reads"
    [
      ( "providers",
        [
          Alcotest.test_case "GitHub comments, reviews, and state history" `Quick test_github;
          Alcotest.test_case "GitLab threaded notes and duplicate pages" `Quick test_gitlab;
          Alcotest.test_case "GitHub issue" `Quick (test_issue true);
          Alcotest.test_case "GitLab issue" `Quick (test_issue false);
          Alcotest.test_case "GitHub workflow run" `Quick (test_pipeline true);
          Alcotest.test_case "GitLab pipeline" `Quick (test_pipeline false);
          Alcotest.test_case "canonical resource components" `Quick bad_target;
        ] );
    ]
