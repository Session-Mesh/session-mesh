(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let client () =
  let now = ref 1000. and calls = ref [] and response = ref (500, [], "") in
  let send ~meth:_ ~url:_ ~headers ~body:_ =
    calls := List.assoc_opt "If-None-Match" headers :: !calls;
    let status, fields, body = !response in
    Ok (status, Forge_watch_http.response_header (Http.Header.of_list fields), body)
  in
  let get, _, _ = Forge_watch_http.wrap ~now:(fun () -> !now) send in
  let read ?(host = "forge.example") ?(page = 1) ?(token = "fixture") reply =
    response := reply;
    let url = Printf.sprintf "https://%s/comments?page=%d" host page in
    get ~meth:"GET" ~url ~headers:[ ("Authorization", token) ] ~body:None
  in
  (now, calls, read)

let conditional () =
  let _, calls, read = client () in
  let ok = Alcotest.(check (result string string)) in
  let unchanged = (304, [], "") in
  let first = (200, [ ("etag", "W/\"one\"") ], "first") in
  ok "page one" (Ok "first") (read first);
  ok "page two" (Ok "next") (read ~page:2 (200, [ ("etag", "\"two\"") ], "next"));
  ok "revalidated" (Ok "first") (read unchanged);
  ok "only page two changed" (Ok "changed") (read ~page:2 (200, [], "changed"));
  Alcotest.(check bool) "validator cleared" true (Result.is_error (read ~page:2 unchanged));
  Alcotest.(check bool) "credential isolated" true
    (Result.is_error (read ~token:"other" unchanged));
  ok "previous credential" (Ok "first") (read unchanged);
  Alcotest.(check (list (option string))) "per-page validators"
    [ None; None; Some "W/\"one\""; Some "\"two\""; None; None; Some "W/\"one\"" ]
    (List.rev !calls)

let paginated_discussions () =
  let open Mesh_forge_reads in
  let target = Option.get (gitlab ~host:"gitlab.com" ~project:"group/project" 3) in
  let base = "https://gitlab.com/api/v4/projects/group%2Fproject/merge_requests/3" in
  let discussions page = Printf.sprintf "%s/discussions?per_page=100&page=%d" base page in
  let note id =
    Printf.sprintf {|{"id":%d,"system":false,"created_at":"2026-01-01T10:00:00Z"}|} id
  in
  let discussion notes = {|{"notes":[|} ^ String.concat "," notes ^ "]}" in
  let page items = "[" ^ String.concat "," items ^ "]" in
  let first_page = page (List.init 100 (fun i -> discussion [ note (i + 1) ])) in
  let second_page notes = page [ discussion notes ] in
  let routes =
    [ (base, ({|"mr"|}, {|{"state":"opened","title":"A nested MR"}|}));
      (discussions 1, ({|"first"|}, first_page));
      (discussions 2, ({|"second"|}, second_page [ note 101 ]));
      (base ^ "/resource_state_events?per_page=100&page=1",
       ({|"state"|}, {|[{"id":1,"state":"reopened","created_at":"2026-01-01T10:01:00Z"}]|}));
      (base ^ "/approvals", ({|"approvals"|}, {|{"approved_by":[]}|}));
      (base ^ "/pipelines?per_page=100&page=1", ({|"pipelines"|}, "[]")) ]
  in
  let changed = ref false in
  let send ~meth:_ ~url ~headers ~body:_ =
    let tag, body =
      match List.assoc_opt url routes with
      | Some response -> response
      | None -> Alcotest.failf "unexpected fixture URL %s" url
    in
    let validator = List.assoc_opt "If-None-Match" headers in
    Alcotest.(check (option string)) url (if !changed then Some tag else None) validator;
    let status, tag, body =
      if not !changed then (200, tag, body)
      else if url = discussions 2 then
        (200, {|"second-with-reply"|}, second_page [ note 101; note 102 ])
      else (304, tag, "")
    in
    Ok (status, (function "etag" -> Some tag | _ -> None), body)
  in
  let execute, _, _ = Forge_watch_http.wrap ~now:(fun () -> 1000.) send in
  let snapshot () =
    match read target ~token:"fixture" execute with
    | Ok snapshot -> snapshot
    | Error _ -> Alcotest.fail "fixture did not produce a complete snapshot"
  in
  let event_ids snapshot =
    List.map (fun event -> (event.stream, event.id)) snapshot.events |> List.sort compare
  in
  let expected notes =
    ("mr-state", "1") :: List.init notes (fun i -> ("mr-note", string_of_int (i + 1)))
    |> List.sort compare
  in
  let check_events = Alcotest.(check (list (pair string string))) in
  check_events "baseline includes both pages and the state stream" (expected 101)
    (event_ids (snapshot ()));
  changed := true;
  check_events "the reply and all previous events survive revalidation" (expected 102)
    (event_ids (snapshot ()))

let unsafe_tags () =
  let _, calls, read = client () in
  List.iter
    (fun fields ->
      ignore (read (200, fields, "value"));
      Alcotest.(check bool) "nothing cached" true (Result.is_error (read (304, [], ""))))
    [ [ ("etag", "\"tag\"\r\nOther: value") ];
      [ ("etag", "*") ];
      [ ("etag", "\"tag\""); ("cache-control", "private, no-store") ];
      [ ("etag", "\"tag\""); ("Cache-Control", "no-store"); ("cache-control", "private") ] ];
  Alcotest.(check bool) "no outgoing validator" true (List.for_all Option.is_none !calls)

let quota prefix =
  let now, calls, read = client () in
  let headers =
    [ (prefix ^ "limit", "5000"); (prefix ^ "remaining", "5"); (prefix ^ "reset", "1100") ]
  in
  let ok = (200, [], "ok") in
  let count n = Alcotest.(check int) "requests" n (List.length !calls) in
  ignore (read (200, headers, "ok"));
  now := 1099.;
  Alcotest.(check bool) "host paused" true (Result.is_error (read ~page:2 ok));
  count 1;
  ignore (read ~host:"other.example" ok);
  count 2;
  now := 1100.;
  ignore (read (429, [ ("retry-after", "90") ], ""));
  now := 1189.;
  ignore (read ok);
  count 3;
  now := 1190.;
  ignore (read ok);
  count 4

let unknown_limit () =
  let _, calls, read = client () in
  for remaining = 9 downto 0 do
    ignore (read (200, [ ("ratelimit-remaining", string_of_int remaining) ], "ok"))
  done;
  Alcotest.(check int) "stop with one request left" 9 (List.length !calls)

let secondary_throttle () =
  let now, calls, read = client () in
  ignore (read (429, [ ("x-ratelimit-remaining", "4500");
                       ("x-ratelimit-reset", "4500"); ("retry-after", "60") ], ""));
  now := 1059.;
  ignore (read (200, [], "ok"));
  Alcotest.(check int) "paused until Retry-After" 1 (List.length !calls);
  now := 1060.;
  Alcotest.(check (result string string)) "resumed before the primary reset"
    (Ok "ok") (read (200, [], "ok"))

let serialized_reads () =
  Eio_main.run (fun _ ->
    let now = ref 1000. and reset = ref 1100 and remaining = ref 20 in
    let host = "forge.example" in
    let send ~meth:_ ~url:_ ~headers:_ ~body:_ =
      decr remaining;
      let quota = !remaining in
      Eio.Fiber.yield ();
      Ok (200, (function
        | "ratelimit-limit" -> Some "20"
        | "ratelimit-remaining" -> Some (string_of_int quota)
        | "ratelimit-reset" -> Some (string_of_int !reset)
        | _ -> None), "ok")
    in
    let execute, with_read, _ = Forge_watch_http.wrap ~now:(fun () -> !now) send in
    let batch () =
      let completed = ref 0 in
      Eio.Fiber.List.iter (fun watch ->
        with_read host (fun () ->
          let rec read_pages page =
            if page > 5 then incr completed
            else
              let url = Printf.sprintf "https://%s/%d?page=%d" host watch page in
              if Result.is_ok (execute ~meth:"GET" ~url ~headers:[] ~body:None)
              then read_pages (page + 1)
          in
          read_pages 1))
        (List.init 16 Fun.id);
      !completed
    in
    Alcotest.(check int) "the first concurrent batch runs out of quota" 0 (batch ());
    now := 1100.;
    reset := 1200;
    remaining := 20;
    Alcotest.(check int) "three complete reads fit in the next window" 3 (batch ()))

let () =
  Alcotest.run "forge watch HTTP"
    [ ( "conditional",
        [ Alcotest.test_case "mixed pages" `Quick conditional;
          Alcotest.test_case "reply on the second discussion page" `Quick paginated_discussions;
          Alcotest.test_case "unsafe validators" `Quick unsafe_tags ] );
      ( "quota",
        [ Alcotest.test_case "small unknown limit" `Quick unknown_limit;
          Alcotest.test_case "secondary throttle" `Quick secondary_throttle;
          Alcotest.test_case "serialized reads after reset" `Quick serialized_reads;
          Alcotest.test_case "GitHub" `Quick (fun () -> quota "x-ratelimit-");
          Alcotest.test_case "GitLab" `Quick (fun () -> quota "ratelimit-") ] ) ]
