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
      ("/pulls/7", Ok {|{"state":"closed","merged":true,"title":"<draft>","html_url":"https://other.invalid"}|});
      (page "/issues/7/comments", Ok {|[{"id":11,"created_at":"2026-01-01T10:00:00Z","html_url":"http://other.example/"}]|});
      (page "/pulls/7/comments", Ok {|[{"id":11,"created_at":"2026-01-01T11:00:00+01:00"}]|});
      (page "/pulls/7/reviews", Ok {|[{"id":11,"state":"COMMENTED","body":"comment","submitted_at":"2026-01-01T10:00:00Z"}]|});
      (page "/issues/7/events", Ok ("[" ^ String.concat "," issue_events ^ "]"));
      ("/issues/7/events?per_page=100&page=2", Ok ("[" ^ closed_with_merge ^ "]"));
    ]
  in
  let snapshot = ok (read ~base target routes) in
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
        ("/merge_requests/3", Ok {|{"state":"opened","title":"A nested MR"}|});
        (page "/merge_requests/3/discussions", Ok first_page);
        (second, Ok ("[" ^ notes ^ {|,{"notes":[{"id":42,"system":false,"created_at":"2026-01-01T10:03:00Z"}]}]|}));
        (page "/merge_requests/3/resource_state_events", Ok {|[
          {"id":5,"state":"closed","created_at":"2026-01-01T10:01:00Z"},
          {"id":6,"state":"reopened","created_at":"2026-01-01T10:02:00Z"}]|});
      ]
  in
  (match read ~base target ((second, Error "failed second page") :: routes) with
  | Error Failed_read -> ()
  | _ -> Alcotest.fail "second page failure produced a partial snapshot");
  let snapshot = read ~base target routes |> ok in
  Alcotest.(check (option string)) "MR title" (Some "A nested MR") snapshot.title;
  Alcotest.(check (pair string string)) "MR destination" ("group/sub/project #3", "https://gitlab.com/group/sub/project/-/merge_requests/3") (display target);
  check "stable IDs across pages"
    [ "mr-note:4"; "mr-state:5"; "mr-state:6"; "mr-note:42" ]
    (List.map (fun e -> e.stream ^ ":" ^ e.id) snapshot.events);
  singleton "https://gitlab.com/group/sub/project/-/merge_requests/3#note_4" "mr-note:4"
    { snapshot with events = [ List.hd snapshot.events ] }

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
          Alcotest.test_case "canonical resource components" `Quick bad_target;
        ] );
    ]
