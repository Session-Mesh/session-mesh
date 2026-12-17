(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Tests of the History libraries on transcripts written into a temporary home
   (the vectors of tests/test_history.py); the comparison with the Python
   modules is in tests/history-ocaml-differential.test.ts. *)

open Mesh_history_state
open Mesh_history_opencode
module I = Mesh_history_index

let sid = "0a1b2c3d-1111-2222-3333-444455556666"
let sid2 = "0a1b2c3d-1111-2222-3333-444455557777"
let codex_sid = "019a0000-aaaa-bbbb-cccc-ddddeeeeffff"

let rec mkdir_p d =
  if not (Sys.file_exists d) then (
    mkdir_p (Filename.dirname d);
    Unix.mkdir d 0o755)

let rec rm_rf p =
  match Unix.lstat p with
  | exception Unix.Unix_error _ -> ()
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Array.iter (fun n -> rm_rf (Filename.concat p n)) (Sys.readdir p);
      Unix.rmdir p
  | _ -> Unix.unlink p

let write path text =
  mkdir_p (Filename.dirname path);
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

let append path text =
  Out_channel.with_open_gen [ Open_append; Open_binary ] 0o644 path (fun oc ->
      output_string oc text)

let set_mtime path t = Unix.utimes path t t

let lines l =
  String.concat "" (List.map (fun j -> Yojson.Safe.to_string j ^ "\n") l)

let clock = ref 1_800_000_000.

type home = { dir : string; cache : string }

let with_home f =
  let dir = Filename.temp_file "hist" "" in
  Sys.remove dir;
  Unix.mkdir dir 0o700;
  Fun.protect
    ~finally:(fun () -> rm_rf dir)
    (fun () -> f { dir; cache = Filename.concat dir "cache" })

let env h : I.env =
  let at p = Filename.concat h.dir p in
  let tbl = Hashtbl.create 4 in
  Hashtbl.replace tbl "PI_CODING_AGENT_DIR" (at "pi");
  {
    I.home = h.dir;
    claude = at ".claude";
    codex = at ".codex";
    cache_file = Filename.concat h.cache "history.json";
    conf_dir = at "conf";
    getenv = (fun k -> Hashtbl.find_opt tbl k);
    now = (fun () -> !clock);
    now_ns = (fun () -> int_of_float (!clock *. 1e9));
    mono = (fun () -> !clock);
    rand = (fun () -> Random.bits () lor (Random.bits () lsl 30));
    which = (fun n -> n = "rg");
    log = (fun _ -> ());
  }

let claude_path h id =
  Filename.concat h.dir (Printf.sprintf ".claude/projects/-x/%s.jsonl" id)

let claude_lines ?(text = "hello there") cwd =
  [
    `Assoc
      [
        ("type", `String "user");
        ("timestamp", `String "2026-10-01T10:00:00Z");
        ("cwd", `String cwd);
        ("gitBranch", `String "main");
        ("version", `String "2.0");
        ("message", `Assoc [ ("content", `String text) ]);
      ];
    `Assoc
      [
        ("type", `String "assistant");
        ("timestamp", `String "2026-10-01T10:00:05Z");
        ( "message",
          `Assoc
            [
              ("id", `String "m1");
              ("model", `String "claude-x");
              ( "content",
                `List
                  [
                    `Assoc [ ("type", `String "text"); ("text", `String "hi") ];
                  ] );
              ( "usage",
                `Assoc [ ("input_tokens", `Int 3); ("output_tokens", `Int 4) ]
              );
            ] );
      ];
    `Assoc [ ("type", `String "ai-title"); ("aiTitle", `String "A title") ];
  ]

let put_claude ?(id = sid) ?text h =
  let p = claude_path h id in
  write p (lines (claude_lines ?text h.dir));
  set_mtime p 1_790_000_000.;
  p

let items idx =
  let l, _, _ = I.listing idx ~since:None in
  l

let field k = function `Assoc l -> List.assoc k l | _ -> `Null
let ids idx = List.map (fun it -> field "id" it) (items idx)
let str = function `String s -> s | _ -> "?"

let jstr =
  Alcotest.testable
    (fun fmt j -> Format.pp_print_string fmt (Yojson.Safe.to_string j))
    ( = )

let codex_path h =
  Filename.concat h.dir
    (Printf.sprintf
       ".codex/sessions/2026/10/01/rollout-2026-10-01T10-00-00-%s.jsonl"
       codex_sid)

let codex_meta ?(id = codex_sid) ?(source = `String "cli") h =
  `Assoc
    [
      ("type", `String "session_meta");
      ("timestamp", `String "2026-10-01T10:00:00Z");
      ( "payload",
        `Assoc [ ("id", `String id); ("cwd", `String h.dir); ("source", source) ]
      );
    ]

let codex_event text =
  `Assoc
    [
      ("type", `String "event_msg");
      ( "payload",
        `Assoc [ ("type", `String "user_message"); ("message", `String text) ]
      );
    ]

let codex_response ~role ~kind text =
  `Assoc
    [
      ("type", `String "response_item");
      ( "payload",
        `Assoc
          [
            ("type", `String "message");
            ("role", `String role);
            ( "content",
              `List [ `Assoc [ ("type", `String kind); ("text", `String text) ] ]
            );
          ] );
    ]

let codex_user_response = codex_response ~role:"user" ~kind:"input_text"

let scan_codex h rows =
  let path = codex_path h in
  write path (lines rows);
  set_mtime path 1_790_000_000.;
  let index = I.create (env h) in
  Alcotest.(check bool) "initial scan" true (I.refresh index);
  index

let only_codex index =
  match items index with
  | [ item ] ->
      Alcotest.check jstr "conversation id" (`String codex_sid) (field "id" item);
      item
  | _ -> Alcotest.fail "expected one Codex conversation"

let test_codex_response_messages () =
  with_home (fun h ->
      let idx =
        scan_codex h
          [
            codex_meta h;
            codex_user_response "recover my audit";
            codex_response ~role:"assistant" ~kind:"output_text"
              "audit recovered";
          ]
      in
      let item = only_codex idx in
      Alcotest.check jstr "one user message" (`Int 1) (field "n_user" item);
      Alcotest.check jstr "one assistant message" (`Int 1)
        (field "n_assistant" item);
      Alcotest.check jstr "first prompt" (`String "recover my audit")
        (field "first" item);
      Alcotest.check jstr "last answer" (`String "audit recovered")
        (field "last_assistant" item))

let test_codex_pairs_both_orders () =
  let event = codex_event "same prompt" in
  let response = codex_user_response "same prompt" in
  let check_pairs order a b =
    with_home (fun h ->
        let idx = scan_codex h [ codex_meta h; a; b; a; b ] in
        Alcotest.check jstr order (`Int 2) (field "n_user" (only_codex idx)))
  in
  check_pairs "event before response" event response;
  check_pairs "response before event" response event

let test_codex_pair_survives_reload () =
  with_home (fun h ->
      let idx = scan_codex h [ codex_meta h; codex_event "same prompt" ] in
      I.flush idx;
      let cached = I.create (env h) in
      Alcotest.(check bool)
        "unchanged file loaded from cache" false (I.refresh cached);
      Alcotest.check jstr "cached user message" (`Int 1)
        (field "n_user" (only_codex cached));
      let path = codex_path h in
      append path (lines [ codex_user_response "same prompt" ]);
      set_mtime path 1_790_000_001.;
      let restarted = I.create (env h) in
      Alcotest.(check bool) "appended response read" true (I.refresh restarted);
      Alcotest.check jstr "the two forms still count once" (`Int 1)
        (field "n_user" (only_codex restarted)))

let test_old_codex_cache_is_reparsed () =
  with_home (fun h ->
      let idx = scan_codex h [ codex_meta h; codex_event "same prompt" ] in
      I.flush idx;
      let cache_file = (env h).cache_file in
      let cache = Yojson.Safe.from_file cache_file in
      let update key f obj =
        let fields = Yojson.Safe.Util.to_assoc obj in
        `Assoc ((key, f (List.assoc key fields)) :: List.remove_assoc key fields)
      in
      let stale =
        update "v" (fun _ -> `Int 3) cache
        |> update "files"
             (update (codex_path h)
                (update "s" (update "n_user" (fun _ -> `Int 0))))
      in
      Yojson.Safe.to_file cache_file stale;
      let restarted = I.create (env h) in
      Alcotest.(check bool)
        "unchanged transcript was parsed" true (I.refresh restarted);
      Alcotest.check jstr "the obsolete count was ignored" (`Int 1)
        (field "n_user" (only_codex restarted)))

let test_codex_subagent_keeps_its_identity () =
  with_home (fun h ->
      let source =
        `Assoc [ ("subagent", `Assoc [ ("parent_thread_id", `String sid) ]) ]
      in
      let idx =
        scan_codex h
          [ codex_meta ~source h; codex_meta ~id:sid h; codex_event "child prompt" ]
      in
      Alcotest.(check (list jstr)) "not promoted into the listing" [] (ids idx);
      (match I.find idx Agent.Codex codex_sid with
      | Some (_, state) -> Alcotest.(check bool) "still a subagent" true state.sub
      | None -> Alcotest.fail "missing the subagent's own identity");
      Alcotest.(check bool) "no entry under the parent id" true
        (Option.is_none (I.find idx Agent.Codex sid)))

let test_refresh_indexes_and_reads_only_appended_lines () =
  with_home (fun h ->
      let p = put_claude h in
      let idx = I.create (env h) in
      Alcotest.(check bool) "changed" true (I.refresh idx);
      Alcotest.(check int) "one session" 1 (List.length (items idx));
      let it = List.hd (items idx) in
      Alcotest.check jstr "first" (`String "hello there") (field "first" it);
      Alcotest.check jstr "n_user" (`Int 1) (field "n_user" it);
      Alcotest.(check bool) "unchanged scan" false (I.refresh idx);
      (* a line still being written is read when it is complete, once *)
      append p {|{"type":"user","message":{"content":"second"|};
      set_mtime p 1_790_000_100.;
      ignore (I.refresh idx);
      Alcotest.check jstr "partial line ignored" (`Int 1)
        (field "n_user" (List.hd (items idx)));
      append p "}}\n";
      set_mtime p 1_790_000_200.;
      ignore (I.refresh idx);
      let it = List.hd (items idx) in
      Alcotest.check jstr "complete line read" (`Int 2) (field "n_user" it);
      Alcotest.check jstr "last_user" (`String "second") (field "last_user" it);
      (* a rewrite shorter than the cursor starts again *)
      write p (lines (claude_lines ~text:"fresh" h.dir));
      set_mtime p 1_790_000_300.;
      ignore (I.refresh idx);
      Alcotest.check jstr "after rewrite" (`Int 1)
        (field "n_user" (List.hd (items idx))))

let test_malformed_lines_are_skipped () =
  with_home (fun h ->
      let p = claude_path h sid in
      write p
        ("{broken\n[1]\n"
        ^ lines (claude_lines h.dir)
        ^ "\n{\"type\":\"user\",\"message\":[]}\n");
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      Alcotest.check jstr "still indexed" (`Int 1)
        (field "n_user" (List.hd (items idx))))

let test_file_parse_failure_preserves_the_previous_entry () =
  with_home (fun h ->
      let path = put_claude ~text:(String.make 256 'a') h in
      ignore (put_claude ~id:sid2 h);
      let environment = env h in
      let fail_parse = ref false and failures = ref 0 and logs = ref [] in
      let rand () =
        if !fail_parse then (
          incr failures;
          raise Exit);
        environment.rand ()
      in
      let idx =
        I.create
          { environment with rand; log = (fun entry -> logs := entry :: !logs) }
      in
      ignore (I.refresh idx);
      let before = items idx in
      let rewrite text mtime =
        write path (lines (claude_lines ~text h.dir));
        set_mtime path mtime
      in
      (* A shorter transcript makes the parser allocate a fresh epoch. *)
      fail_parse := true;
      rewrite "bad first" 1_790_000_100.;
      ignore (I.refresh idx);
      ignore (I.refresh idx);
      Alcotest.(check int) "failed stamp tried once" 1 !failures;
      Alcotest.(check int) "one skipped file" 1 (I.skipped_count idx);
      Alcotest.(check (list string)) "one log with path only"
        [ "history: claude file skipped: " ^ path ] !logs;
      Alcotest.(check (list jstr)) "both original entries are kept" before
        (items idx);
      rewrite "still bad" 1_790_000_200.;
      ignore (I.refresh idx);
      Alcotest.(check int) "changed stamp is retried" 2 !failures;
      fail_parse := false;
      rewrite "fine now" 1_790_000_300.;
      ignore (I.refresh idx);
      let entry = Option.get (I.detail idx Agent.Claude sid) in
      Alcotest.check jstr "recovered entry" (`String "fine now")
        (field "last_user" entry);
      Alcotest.(check int) "skip cleared" 0 (I.skipped_count idx))

let test_cache_is_private_and_reloaded () =
  with_home (fun h ->
      ignore (put_claude h);
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      let file = Filename.concat h.cache "history.json" in
      Alcotest.(check bool) "written" true (Sys.file_exists file);
      Alcotest.(check int)
        "file 0600" 0o600
        ((Unix.stat file).Unix.st_perm land 0o777);
      Alcotest.(check int)
        "dir 0700" 0o700
        ((Unix.stat h.cache).Unix.st_perm land 0o777);
      let again = I.create (env h) in
      ignore (I.refresh again);
      Alcotest.(check (list jstr)) "same sessions" (ids idx) (ids again);
      (* a cache of another version is ignored *)
      write file {|{"v":4,"files":{}}|};
      let third = I.create (env h) in
      ignore (I.refresh third);
      Alcotest.(check int) "reindexed" 1 (List.length (items third)))

let test_cache_parents_are_created () =
  with_home (fun h ->
      ignore (put_claude h);
      let nested =
        { h with cache = Filename.concat h.dir "no/such/parents/cache" }
      in
      let idx = I.create (env nested) in
      Alcotest.(check bool) "refresh" true (I.refresh idx);
      let file = Filename.concat nested.cache "history.json" in
      Alcotest.(check bool) "written" true (Sys.file_exists file);
      Alcotest.(check int)
        "file 0600" 0o600
        ((Unix.stat file).Unix.st_perm land 0o777);
      Alcotest.(check int)
        "dir 0700" 0o700
        ((Unix.stat nested.cache).Unix.st_perm land 0o777))

let test_cache_write_failure_does_not_break_refresh () =
  with_home (fun h ->
      ignore (put_claude h);
      write h.cache "a file where the cache directory should be";
      let idx = I.create (env h) in
      Alcotest.(check bool) "refresh" true (I.refresh idx);
      Alcotest.(check int) "indexed" 1 (List.length (items idx)))

let test_account_roots_are_added_and_removed () =
  with_home (fun h ->
      let default = put_claude h in
      let root = Filename.concat h.dir "work-profile" in
      let account_file id = Filename.concat root ("projects/-work/" ^ id ^ ".jsonl") in
      let in_both = account_file sid and only_in_account = account_file sid2 in
      List.iter (fun file -> write file (lines (claude_lines h.dir)))
        [ in_both; only_in_account ];
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      Alcotest.(check (option jstr)) "outside the default index" None
        (I.detail idx Agent.Claude sid2);
      Alcotest.(check bool) "added profile roots" true
        (I.set_account_roots idx
           [ (Agent.Claude, root); (Agent.Claude, "relative"); (Agent.Gemini, root) ]);
      Alcotest.(check bool) "only the absolute Claude root was added" false
        (I.set_account_roots idx [ (Agent.Claude, root) ]);
      ignore (I.refresh idx);
      let detail = Option.get (I.detail idx Agent.Claude sid2) in
      Alcotest.check jstr "profile-only transcript is indexed" (`String h.dir)
        (field "cwd" detail);
      Alcotest.(check (list string)) "both holders" (List.sort String.compare [ default; in_both ])
        (I.holders idx (Agent.Claude, Some sid));
      Alcotest.(check (list string)) "the profile is the only holder" [ only_in_account ]
        (I.holders idx (Agent.Claude, Some sid2));
      Alcotest.(check bool) "removed profile roots" true (I.set_account_roots idx []);
      ignore (I.refresh idx);
      Alcotest.(check (option jstr)) "profile-only transcript is dropped" None
        (I.detail idx Agent.Claude sid2);
      Alcotest.(check (list string)) "the default holder remains" [ default ]
        (I.holders idx (Agent.Claude, Some sid));
      Alcotest.(check bool) "profile transcripts stay on disk" true
        (List.for_all Sys.file_exists [ in_both; only_in_account ]))

let test_stopped_scan_can_restart () =
  with_home (fun h ->
      ignore (put_claude h);
      let idx = I.create (env h) in
      I.request_stop idx;
      Alcotest.(check bool) "stopped before the first file" false (I.refresh idx);
      Alcotest.(check (list jstr)) "nothing indexed yet" [] (ids idx);
      I.flush idx;
      Alcotest.(check bool) "the next scan runs" true (I.refresh idx);
      Alcotest.(check (list jstr)) "the transcript is indexed" [ `String sid ]
        (ids idx))

let test_non_file_failure_does_not_end_the_scan () =
  with_home (fun h ->
      ignore (put_claude h);
      write (Filename.concat h.dir ".codex/state_0.sqlite") "codex title source";
      let failing = ref true and logs = ref [] and finishes = ref 0 in
      let codex_titles ~db:_ = if !failing then raise Exit else Ok [] in
      let environment = { (env h) with log = (fun entry -> logs := entry :: !logs) } in
      let mirror = { I.no_mirror with finish = (fun () -> incr finishes) } in
      let idx = I.create ~mirror ~codex_titles environment in
      Alcotest.(check bool) "the transcript was read" true (I.refresh idx);
      Alcotest.(check bool) "scan is degraded" true (I.scan_degraded idx);
      Alcotest.(check int) "no file failure" 0 (I.failed_file_count idx);
      Alcotest.(check bool) "cache still saved" true
        (Sys.file_exists environment.cache_file);
      Alcotest.(check (list jstr)) "the index still serves" [ `String sid ]
        (ids idx);
      ignore (I.refresh idx);
      Alcotest.(check int) "database finish ran on both scans" 2 !finishes;
      Alcotest.(check (list string))
        "the recurring step failure is logged once"
        [ "history: scan step codex titles failed" ] !logs;
      failing := false;
      ignore (I.refresh idx);
      Alcotest.(check bool) "the recovered scan is healthy" false
        (I.scan_degraded idx))

let test_a_failed_source_scan_keeps_the_index () =
  with_home (fun h ->
      ignore (put_claude h);
      let fail_sources = ref false in
      let environment = env h in
      let getenv key =
        if key = "PI_CODING_AGENT_DIR" && !fail_sources then raise Exit;
        environment.getenv key
      in
      let idx = I.create { environment with getenv } in
      ignore (I.refresh idx);
      let generation = I.gen idx in
      fail_sources := true;
      Alcotest.(check bool) "no index change" false (I.refresh idx);
      Alcotest.(check bool) "source scan degraded" true (I.scan_degraded idx);
      Alcotest.(check (list jstr)) "the indexed session is kept" [ `String sid ]
        (ids idx);
      Alcotest.(check int) "no generation change" generation (I.gen idx);
      fail_sources := false;
      ignore (I.refresh idx);
      Alcotest.(check bool) "the next scan recovers" false (I.scan_degraded idx))

let test_listing_deltas () =
  with_home (fun h ->
      ignore (put_claude h);
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      let g = I.gen idx in
      let unchanged, gone, full = I.listing idx ~since:(Some g) in
      Alcotest.(check (list jstr)) "no changes" [] unchanged;
      Alcotest.(check (list jstr)) "no removals" [] gone;
      Alcotest.(check bool)
        "at the current generation, no full snapshot" false full;
      ignore (put_claude ~id:sid2 h);
      ignore (I.refresh idx);
      let got, gone, full = I.listing idx ~since:(Some g) in
      Alcotest.(check bool) "delta" false full;
      Alcotest.(check (list jstr))
        "only the new one"
        [ `String sid2 ]
        (List.map (field "id") got);
      Alcotest.(check (list jstr)) "nothing gone" [] gone;
      let g2 = I.gen idx in
      Sys.remove (claude_path h sid);
      ignore (I.refresh idx);
      let got, gone, full = I.listing idx ~since:(Some g2) in
      Alcotest.(check bool) "delta after removal" false full;
      Alcotest.(check int) "no changed item" 0 (List.length got);
      Alcotest.(check (list jstr)) "removal" [ `String ("claude:" ^ sid) ] gone;
      let got, gone, full = I.listing idx ~since:(Some (I.gen idx + 1000)) in
      Alcotest.(check bool)
        "a generation from the future gets everything" true full;
      Alcotest.(check (list jstr)) "all current sessions"
        [ `String sid2 ] (List.map (field "id") got);
      Alcotest.(check (list jstr)) "a full snapshot has no removals" [] gone;
      let _, _, full = I.listing idx ~since:(Some 1) in
      Alcotest.(check bool) "before the process gets everything" true full)

let test_poll_before_cache_load () =
  with_home (fun h ->
      ignore (put_claude h);
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      I.flush idx;
      let restarted = I.create (env h) in
      Alcotest.(check (list jstr)) "no sessions before loading the cache" []
        (ids restarted);
      let early = I.gen restarted in
      Alcotest.(check bool) "cached transcript does not need re-parsing" false
        (I.refresh restarted);
      let got, gone, full = I.listing restarted ~since:(Some early) in
      Alcotest.(check bool) "full snapshot for the early client" true full;
      Alcotest.(check (list jstr)) "cached session is present" [ `String sid ]
        (List.map (field "id") got);
      Alcotest.(check (list jstr)) "no removals" [] gone)

let test_delete () =
  with_home (fun h ->
      let p = put_claude h in
      let extra = Filename.concat h.dir (".claude/file-history/" ^ sid) in
      mkdir_p extra;
      write (Filename.concat extra "f") "x";
      let sub = Filename.concat (Filename.dirname p) sid in
      mkdir_p sub;
      let outside = Filename.concat h.dir "outside" in
      mkdir_p outside;
      write (Filename.concat outside "keep") "keep";
      Unix.symlink outside
        ( Filename.concat h.dir (".claude/session-env/" ^ sid) |> fun l ->
          mkdir_p (Filename.dirname l);
          l );
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      clock := 1_790_000_050.;
      (match I.delete idx Agent.Claude sid with
      | Error I.Busy -> ()
      | _ -> Alcotest.fail "a recent transcript is refused");
      Alcotest.(check bool) "kept" true (Sys.file_exists p);
      (match I.delete idx Agent.Claude "unknown-id-0001" with
      | Error I.Not_found -> ()
      | _ -> Alcotest.fail "lookup");
      clock := 1_790_100_000.;
      (match I.delete idx Agent.Claude sid with
      | Ok () -> ()
      | _ -> Alcotest.fail "an old transcript is removed");
      Alcotest.(check bool) "transcript gone" false (Sys.file_exists p);
      Alcotest.(check bool) "session folder gone" false (Sys.file_exists sub);
      Alcotest.(check bool) "file-history gone" false (Sys.file_exists extra);
      Alcotest.(check bool)
        "a link is not followed" true
        (Sys.file_exists (Filename.concat outside "keep"));
      Alcotest.(check int) "not listed" 0 (List.length (items idx));
      (* an id that is not a plain one never reaches the file system *)
      let weird = claude_path h "weird.name" in
      write weird (lines (claude_lines h.dir));
      set_mtime weird 1_790_000_000.;
      ignore (I.refresh idx);
      Alcotest.(check int) "indexed" 1 (List.length (items idx));
      (match I.delete idx Agent.Claude "weird.name" with
      | Error I.Not_found -> ()
      | _ -> Alcotest.fail "refused");
      Alcotest.(check bool) "weird kept" true (Sys.file_exists weird);
      let cp =
        Filename.concat h.dir
          ".copilot/session-state/6e4b2d63-1d4f-4a8f-8c72-4b8e9d1a2f33/events.jsonl"
      in
      write cp
        (lines
           [
             `Assoc
               [
                 ("id", `String "e0");
                 ("type", `String "session.start");
                 ( "data",
                   `Assoc
                     [
                       ( "sessionId",
                         `String "6e4b2d63-1d4f-4a8f-8c72-4b8e9d1a2f33" );
                     ] );
               ];
             `Assoc
               [
                 ("id", `String "e1");
                 ("type", `String "user.message");
                 ("data", `Assoc [ ("content", `String "hi") ]);
               ];
           ]);
      let e =
        {
          (env h) with
          getenv =
            (fun k ->
              if k = "COPILOT_HOME" then Some (Filename.concat h.dir ".copilot")
              else None);
        }
      in
      let idx = I.create e in
      ignore (I.refresh idx);
      match
        I.delete idx Agent.Copilot "6e4b2d63-1d4f-4a8f-8c72-4b8e9d1a2f33"
      with
      | Error I.Unsupported -> ()
      | _ -> Alcotest.fail "copilot conversations are not deleted")

let test_a_failed_file_is_counted_and_skipped () =
  with_home (fun h ->
      ignore (put_claude h);
      let bad = claude_path h sid2 in
      write bad (lines (claude_lines h.dir));
      Unix.chmod bad 0o000;
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      Unix.chmod bad 0o644;
      if Unix.getuid () <> 0 then (
        Alcotest.(check int) "skipped" 1 (I.skipped_count idx);
        Alcotest.(check int) "the other is indexed" 1 (List.length (items idx)));
      Alcotest.(check bool)
        "not degraded: a file failure is counted" false (I.scan_degraded idx))

let test_delete_of_a_vanished_file () =
  with_home (fun h ->
      let path = put_claude h in
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      Sys.remove path;
      (match I.delete idx Agent.Claude sid with
      | Error I.Not_found -> ()
      | _ -> Alcotest.fail "expected the vanished transcript to be not found");
      Alcotest.(check (list jstr)) "the stale entry is removed" [] (ids idx))

let test_search_helpers () =
  with_home (fun h ->
      ignore (put_claude h);
      let idx = I.create (env h) in
      ignore (I.refresh idx);
      Alcotest.(check (option (list string)))
        "empty refused" None (I.search_argv idx "");
      Alcotest.(check (option (list string)))
        "multi-line refused" None (I.search_argv idx "a\nb");
      (match I.search_argv idx "needle.*" with
      | Some ("rg" :: rest) ->
          Alcotest.(check bool)
            "literal and delimited" true
            (List.mem "-F" rest && List.mem "--" rest);
          Alcotest.(check bool)
            "directories, not files" false
            (List.exists
               (fun a ->
                 Filename.check_suffix a ".jsonl" && String.contains a '/')
               rest)
      | _ -> Alcotest.fail "rg command");
      let none = { (env h) with which = (fun _ -> false) } in
      (match I.search_argv (I.create none) "q" with
      | Some ("grep" :: _) -> ()
      | _ -> Alcotest.fail "grep fallback");
      let sub =
        Filename.concat
          (Filename.dirname (claude_path h sid))
          (sid ^ "/subagents/agent-1.jsonl")
      in
      Alcotest.(check (list string))
        "indexed only"
        [ "claude:" ^ sid ]
        (I.search_ids idx [ claude_path h sid; sub; "/elsewhere.jsonl" ]);
      Alcotest.(check (list string))
        "each id once, best first" [ "a"; "b"; "c" ]
        (I.merge_search ~ranked:[ "a"; "b" ] ~found:[ "b"; "c" ] ~stored:[ "a" ]);
      Alcotest.(check (option string)) "short" None (I.search_guard " he ");
      Alcotest.(check (option string))
        "trimmed" (Some "hey") (I.search_guard " hey ");
      Alcotest.(check (option string))
        "multi-line" None
        (I.search_guard "abc\ndef");
      Alcotest.(check (list string))
        "output lines" [ "/a"; "/b" ]
        (I.parse_search_output "/a\n/b\n"))

(* ---- OpenCode, on an in-memory store *)

module Fake = struct
  type msg = { rowid : int; id : string; data : string }

  type db = {
    mutable present : bool;
    mutable locked : bool;
    mutable sessions : sql list list;
    mutable msgs : msg list;
    mutable opened : int;
    mutable closed : int;
  }

  let db =
    {
      present = true;
      locked = false;
      sessions = [];
      msgs = [];
      opened = 0;
      closed = 0;
    }

  type t = unit

  let open_ () =
    if db.present then (
      db.opened <- db.opened + 1;
      Some ())
    else None

  let file_exists () = db.present
  let close () = db.closed <- db.closed + 1

  let session_rows () = function
    | Session_v1 -> if db.locked then raise Sql_error else Some db.sessions
    | Session_v2 -> None

  let has_session_messages () ~sid:_ = false
  let has_table () ~kind:_ = true

  let row_id () ~kind:_ ~sid:_ ~rowid =
    Option.map
      (fun m -> m.id)
      (List.find_opt (fun m -> m.rowid = rowid) db.msgs)

  let count_upto () ~kind:_ ~sid:_ ~rowid =
    List.length (List.filter (fun m -> m.rowid <= rowid) db.msgs)

  let messages () ~kind:_ ~sid:_ ~after ~upto =
    List.filter_map
      (fun (m : msg) ->
        if
          m.rowid > after
          && match upto with Some u -> m.rowid <= u | None -> true
        then
          Some
            {
              rowid = m.rowid;
              id = m.id;
              typ = None;
              data = m.data;
              parts = (fun () -> []);
            }
        else None)
      db.msgs

  let search () _ ~cancelled:_ = []
end

let oc_message rowid text role =
  {
    Fake.rowid;
    id = Printf.sprintf "msg_%d" rowid;
    data =
      Yojson.Safe.to_string
        (`Assoc
           [
             ("role", `String role);
             ("tokens", `Assoc [ ("input", `Int 5); ("output", `Int 2) ]);
             ("modelID", `String "oc-m");
           ]);
  }
  |> fun m -> (m, text)

let test_opencode_settles_the_newest_message_only_when_idle () =
  let module Oc = Mesh_history_opencode.Make (Fake) in
  Fake.db.sessions <-
    [
      [
        Text "ses_abcdefgh1234";
        Text "/w";
        Text "New session - x";
        Text "1.0";
        Int 1_000_000;
        Int 1_001_000;
      ];
    ];
  Fake.db.msgs <-
    [ fst (oc_message 1 "" "user"); fst (oc_message 2 "" "assistant") ];
  let store = Option.get (Fake.open_ ()) in
  let rows = Oc.rows store in
  Alcotest.(check int) "one conversation" 1 (List.length rows);
  let table, row = List.assoc "ses_abcdefgh1234" rows in
  let s, inc = Oc.state store table row None ~now:1005. in
  Alcotest.(check bool) "placeholder title dropped" true (s.title = "");
  Alcotest.(check int) "view counts the unsettled message" 1 s.n_assistant;
  Alcotest.(check bool) "still open" true inc.is_open;
  Alcotest.(check int) "only the first settled" 1 inc.n;
  let s, inc = Oc.state store table row (Some inc) ~now:1100. in
  Alcotest.(check bool) "idle: everything settles" false inc.is_open;
  Alcotest.(check int) "both settled" 2 inc.n;
  Alcotest.(check int) "tokens of the assistant message" 5 s.tin;
  (* a deleted row makes the cursor invalid: a full re-read, a new epoch *)
  Fake.db.msgs <- [ fst (oc_message 2 "" "assistant") ];
  let s, inc2 = Oc.state store table row (Some inc) ~now:1100. in
  Alcotest.(check int) "epoch moved" (inc.oc_epoch + 1) inc2.oc_epoch;
  Alcotest.(check int) "reread" 1 s.n_assistant;
  Alcotest.(check bool)
    "typed row refuses a foreign id" true
    (typed_row [ Text "x"; Null; Null; Null; Null; Null ] = None);
  match
    typed_row
      [ Text "ses_abcdefgh1234"; Int 5; Null; Null; Text "x"; Text "when" ]
  with
  | Some r ->
      Alcotest.(check bool)
        "a text date becomes a key" true
        (r.key = Stamp.Repr "'when'" && r.updated = None && r.cwd = "")
  | None -> Alcotest.fail "row"

let test_opencode_store_gone_or_locked () =
  let oc = I.opencode_of_store (module Fake : Mesh_history_opencode.STORE) in
  with_home (fun h ->
      Fake.db.present <- true;
      Fake.db.locked <- false;
      Fake.db.sessions <-
        [
          [
            Text "ses_abcdefgh1234"; Text "/w"; Text "t"; Text "1"; Int 1; Int 2;
          ];
        ];
      Fake.db.msgs <- [ fst (oc_message 1 "" "user") ];
      let idx = I.create ~opencode:oc (env h) in
      ignore (I.refresh idx);
      Alcotest.(check int) "listed" 1 (List.length (items idx));
      Fake.db.locked <- true;
      ignore (I.refresh idx);
      Alcotest.(check int)
        "a locked store keeps its conversations" 1
        (List.length (items idx));
      Fake.db.locked <- false;
      Fake.db.present <- false;
      ignore (I.refresh idx);
      Alcotest.(check int)
        "a store that is gone empties them" 0
        (List.length (items idx)));
  Fake.db.present <- true

let oc_session ?(updated = Int 2) () =
  [ Text "ses_abcdefgh1234"; Text "/w"; Text "t"; Text "1"; Int 1; updated ]

let test_opencode_read_failure_preserves_the_previous_entry () =
  let fail_read = ref false and reads = ref 0 in
  let module Store = struct
    include Fake

    let messages con ~kind ~sid ~after ~upto =
      incr reads;
      if !fail_read then raise Exit;
      Fake.messages con ~kind ~sid ~after ~upto
  end in
  let oc = I.opencode_of_store (module Store) in
  with_home (fun h ->
      Fake.db.present <- true;
      Fake.db.locked <- false;
      let update n = Fake.db.sessions <- [ oc_session ~updated:(Int n) () ] in
      update 1000;
      Fake.db.msgs <- [ fst (oc_message 1 "" "user") ];
      let idx = I.create ~opencode:oc (env h) in
      ignore (I.refresh idx);
      let before = items idx and initial_reads = !reads in
      Alcotest.(check int) "one initial conversation" 1 (List.length before);
      fail_read := true;
      update 2000;
      ignore (I.refresh idx);
      ignore (I.refresh idx);
      Alcotest.(check int) "failed stamp tried once" (initial_reads + 1) !reads;
      Alcotest.(check int) "one skipped conversation" 1 (I.skipped_count idx);
      Alcotest.(check (list jstr)) "original conversation is kept" before
        (items idx);
      fail_read := false;
      update 3000;
      Fake.db.msgs <- Fake.db.msgs @ [ fst (oc_message 2 "" "user") ];
      ignore (I.refresh idx);
      Alcotest.(check int) "changed stamp is retried" (initial_reads + 2) !reads;
      let entry = Option.get (I.detail idx Agent.Opencode "ses_abcdefgh1234") in
      Alcotest.check jstr "new message is visible" (`Int 2)
        (field "n_user" entry);
      Alcotest.(check int) "skip cleared" 0 (I.skipped_count idx))

let test_opencode_store_is_closed_when_a_callback_raises () =
  let module Oc = Mesh_history_opencode.Make (Fake) in
  Fake.db.present <- true;
  Fake.db.locked <- false;
  Fake.db.sessions <- [ oc_session () ];
  Fake.db.msgs <- [ fst (oc_message 1 "" "user") ];
  let opened = Fake.db.opened and closed = Fake.db.closed in
  (match
     Oc.sync ~now:2000. ~known:[] ~broken:(Hashtbl.create 1)
       ~seen:(Hashtbl.create 1)
       ~put:(fun _ _ -> failwith "put")
       ~rand:(fun () -> 1)
   with
  | exception Failure _ -> ()
  | _ -> Alcotest.fail "the callback failure reaches the caller");
  Alcotest.(check int) "opened once" 1 (Fake.db.opened - opened);
  Alcotest.(check int) "closed once" 1 (Fake.db.closed - closed)

let test_opencode_search_checks_cancellation_before_opening () =
  let module Oc = Mesh_history_opencode.Make (Fake) in
  Fake.db.present <- true;
  let opened = Fake.db.opened in
  Alcotest.(check (list string))
    "cancelled" []
    (Oc.search "abc" ~cancelled:(fun () -> true) ~known:(fun _ -> true));
  Alcotest.(check (list string))
    "empty query" []
    (Oc.search "" ~cancelled:(fun () -> false) ~known:(fun _ -> true));
  Alcotest.(check int) "the store was not opened" 0 (Fake.db.opened - opened)

let test_opencode_change_key_of_odd_dates () =
  let key updated =
    match
      typed_row
        [ Text "ses_abcdefgh1234"; Text "/w"; Null; Null; Int 1; updated ]
    with
    | Some r -> (r.key, r.updated)
    | None -> Alcotest.fail "row"
  in
  (* a BLOB date keeps its bytes in the key (repr of the bytes) and shows no date *)
  let k1, u1 = key (Blob "ab") and k2, _ = key (Blob "ac") in
  Alcotest.(check bool)
    "distinct blobs, distinct keys" false (Stamp.equal k1 k2);
  Alcotest.(check bool)
    "blob key is the bytes repr" true (k1 = Stamp.Repr "b'ab'");
  Alcotest.(check bool) "no displayed date" true (u1 = None);
  Alcotest.(check bool)
    "escapes" true
    (fst (key (Blob "a'\n\x01")) = Stamp.Repr "b\"a'\\n\\x01\"");
  (* an integer beyond 1e17 is not a date, like a float of that size *)
  let k, u = key (Int 100_000_000_000_000_000) in
  Alcotest.(check bool) "out-of-range int: no date" true (u = None);
  Alcotest.(check bool)
    "out-of-range int: repr key" true
    (k = Stamp.Repr "100000000000000000")

(* ---- the database layer over the real protocol, in process *)

module Inproc = struct
  type t = Mesh_history_protocol.t
  type failure = Timeout | Read_timeout | Eof | Io of string | Bad_reply

  let path = ref ""
  let fail_next = ref false
  let started = ref 0
  let available = ref true

  let start () =
    if not !available then `No_helper
    else (
      incr started;
      `Started
        (Mesh_history_protocol.create ~open_store:(fun () ->
             Mesh_history_store.open_ ~path:!path ())))

  let alive _ = true

  let exchange t ~timeout:_ ~read:_ req =
    if !fail_next then (
      fail_next := false;
      Error Eof)
    else
      match
        Yojson.Safe.from_string
          (Mesh_history_protocol.handle_line t (Yojson.Safe.to_string req))
      with
      | j -> Ok j
      | exception _ -> Error Bad_reply

  let stop _ = ()
  let shutdown _ = ()
end

module Db = Mesh_history_db_sync.Make (struct
  include Inproc
end)

let with_db f =
  with_home (fun h ->
      mkdir_p h.cache;
      Inproc.path := Filename.concat h.cache "history.sqlite";
      Inproc.available := true;
      Inproc.started := 0;
      let idx = I.create (env h) in
      let cfg =
        {
          Mesh_history_db_sync.view = I.view idx;
          mono = (fun () -> !clock);
          now = (fun () -> !clock);
          log = (fun _ -> ());
          oc_texts = (fun ~kind:_ ~sid:_ ~after:_ ~upto:_ -> None);
        }
      in
      let db = Db.create cfg in
      I.set_mirror idx (Db.mirror db);
      f h idx db)

let test_db_mirrors_the_index () =
  with_db (fun h idx db ->
      ignore (put_claude h);
      ignore (put_claude ~id:sid2 ~text:"second conversation" h);
      ignore (I.refresh idx);
      Alcotest.(check bool)
        "ready after a complete sync" true
        (Db.ready db && Db.live db);
      let from_db = items idx in
      Alcotest.(check int) "two from the database" 2 (List.length from_db);
      let mem = I.create (env h) in
      ignore (I.refresh mem);
      let strip j =
        match j with
        | `Assoc l -> `Assoc (List.filter (fun (k, _) -> k <> "has_summary") l)
        | j -> j
      in
      Alcotest.(check (list jstr))
        "the database lists what the index lists"
        (List.sort compare (List.map strip (items mem)))
        (List.sort compare (List.map strip from_db));
      Alcotest.(check bool)
        "detail from the database" true
        (I.detail idx Agent.Claude sid <> None);
      (match I.db_search idx "conversation" with
      | Some hits ->
          Alcotest.(check (list string)) "ranked hit" [ "claude:" ^ sid2 ] hits
      | None -> Alcotest.fail "the database answers a searchable term");
      Alcotest.(check (option (list string)))
        "a short term is not sent" None (I.db_search idx "he");
      (* a conversation removed from disk leaves the database at the next scan *)
      Sys.remove (claude_path h sid2);
      ignore (I.refresh idx);
      Alcotest.(check int) "forgotten" 1 (List.length (items idx));
      (* appended lines are ingested from the stored cursor *)
      append (claude_path h sid)
        (lines
           [
             `Assoc
               [
                 ("type", `String "user");
                 ("message", `Assoc [ ("content", `String "appended zebra") ]);
               ];
           ]);
      set_mtime (claude_path h sid) 1_790_000_999.;
      ignore (I.refresh idx);
      match I.db_search idx "zebra" with
      | Some [ hit ] -> Alcotest.(check string) "found" ("claude:" ^ sid) hit
      | _ -> Alcotest.fail "appended text is searchable")

(* The text of a Gemini CLI, Copilot CLI, Antigravity (agy) or Mistral Vibe
   transcript reaches the full-text database, not only its title and prompts:
   a reply in the middle is found, lines appended later are found from the
   stored cursor, a rewritten agy transcript replaces what was stored, and a
   Vibe checkpoint that drops a chunk drops its text. *)
let test_db_carries_every_agent () =
  with_db (fun h idx _db ->
      let at p = Filename.concat h.dir p in
      let mtime = ref 1_790_000_000. in
      let put path text =
        write path text;
        mtime := !mtime +. 10.;
        set_mtime path !mtime
      in
      let add path text =
        append path text;
        mtime := !mtime +. 10.;
        set_mtime path !mtime
      in
      let found q =
        ignore (I.refresh idx);
        match I.db_search idx q with Some hits -> List.sort compare hits | None -> Alcotest.failf "%s: no database answer" q
      in
      let o l = `Assoc l and s v = `String v in
      (* Gemini *)
      let gemini_id = "c0ffee00-1111-4222-8333-444455556666" in
      let gemini = at ".gemini/tmp/proj/chats/session-2026-11-01T10-00-c0ffee00.jsonl" in
      let msg id ts kind content = o [ ("id", s id); ("timestamp", s ts); ("type", s kind); ("content", content) ] in
      put gemini
        (lines
           [
             o [ ("sessionId", s gemini_id); ("startTime", s "2026-11-01T10:00:00.000Z");
                 ("lastUpdated", s "2026-11-01T10:00:00.000Z"); ("kind", s "main") ];
             msg "m1" "2026-11-01T10:00:01.000Z" "user" (`List [ o [ ("text", s "first gemini question") ] ]);
             msg "m2" "2026-11-01T10:00:02.000Z" "gemini" (s "a middle gemini answer with gazelle inside");
             msg "m3" "2026-11-01T10:00:03.000Z" "user" (s "second gemini question");
             msg "m4" "2026-11-01T10:00:04.000Z" "gemini" (s "last gemini answer");
           ]);
      Alcotest.(check (list string)) "gemini: a middle reply" [ "gemini:" ^ gemini_id ] (found "gazelle");
      Alcotest.(check (list string)) "gemini: not there yet" [] (found "wildebeest");
      add gemini (lines [ msg "m5" "2026-11-01T10:05:00.000Z" "gemini" (s "appended wildebeest") ]);
      Alcotest.(check (list string)) "gemini: an appended line" [ "gemini:" ^ gemini_id ] (found "wildebeest");
      Alcotest.(check (list string)) "gemini: the earlier text kept" [ "gemini:" ^ gemini_id ] (found "gazelle");
      (* Copilot *)
      let copilot_id = "5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22" in
      let copilot = at (".copilot/session-state/" ^ copilot_id ^ "/events.jsonl") in
      let ev id kind ts data = o [ ("id", s id); ("type", s kind); ("timestamp", s ts); ("data", o data) ] in
      put copilot
        (lines
           [
             ev "e1" "session.start" "2026-11-02T09:00:00.000Z"
               [ ("sessionId", s copilot_id); ("context", o [ ("cwd", s h.dir) ]) ];
             ev "e2" "user.message" "2026-11-02T09:00:05.000Z" [ ("content", s "first copilot prompt") ];
             ev "e3" "assistant.message" "2026-11-02T09:00:09.000Z" [ ("content", s "a middle copilot reply about heron") ];
             ev "e4" "user.message" "2026-11-02T09:00:10.000Z" [ ("content", s "second copilot prompt") ];
             ev "e5" "assistant.message" "2026-11-02T09:00:11.000Z" [ ("content", s "last copilot reply") ];
           ]);
      Alcotest.(check (list string)) "copilot: a middle reply" [ "copilot:" ^ copilot_id ] (found "heron");
      add copilot (lines [ ev "e6" "user.message" "2026-11-02T09:10:00.000Z" [ ("content", s "appended ibis") ] ]);
      Alcotest.(check (list string)) "copilot: an appended event" [ "copilot:" ^ copilot_id ] (found "ibis");
      Alcotest.(check (list string)) "copilot: the earlier text kept" [ "copilot:" ^ copilot_id ] (found "heron");
      (* Antigravity *)
      let agy_id = "9a8b7c6d-1111-4222-8333-444455556666" in
      let agy = at (".gemini/antigravity-cli/brain/" ^ agy_id ^ "/.system_generated/logs/transcript.jsonl") in
      let step kind ts text = o [ ("type", s kind); ("created_at", s ts); ("content", s text) ] in
      put agy
        (lines
           [
             step "USER_INPUT" "2026-11-03T08:00:00Z" "first agy request";
             step "PLANNER_RESPONSE" "2026-11-03T08:00:04Z" "a middle agy plan about okapi";
             step "USER_INPUT" "2026-11-03T08:00:05Z" "second agy request";
             step "PLANNER_RESPONSE" "2026-11-03T08:00:06Z" "last agy plan";
           ]);
      Alcotest.(check (list string)) "agy: a middle plan" [ "agy:" ^ agy_id ] (found "okapi");
      put agy
        (lines
           [
             step "USER_INPUT" "2026-11-03T08:00:00Z" "rewritten agy request";
             step "PLANNER_RESPONSE" "2026-11-03T08:00:04Z" "rewritten plan about quokka";
           ]);
      Alcotest.(check (list string)) "agy: the rewritten text" [ "agy:" ^ agy_id ] (found "quokka");
      Alcotest.(check (list string)) "agy: the old text gone" [] (found "okapi");
      (* Vibe *)
      let vibe_id = "0a1b2c3d-1111-4222-8333-aaaabbbbcccc" in
      let vibe = at (".vibe/logs/session/unified/" ^ vibe_id) in
      put (Filename.concat vibe "meta.json")
        (Yojson.Safe.to_string
           (o [ ("session_id", s vibe_id); ("start_time", s "2026-11-04T07:00:00Z"); ("title", s "T1") ]));
      let chunk c texts =
        put
          (Filename.concat vibe ("chunks/" ^ String.make 64 c ^ ".json"))
          (Yojson.Safe.to_string
             (`List (List.map (fun t -> o [ ("message", o [ ("role", s "user"); ("content", s t) ]) ]) texts)))
      in
      let generation n chunks =
        put
          (Filename.concat vibe (Printf.sprintf "generations/%016d/manifest.json" n))
          (Yojson.Safe.to_string
             (o [ ("checkpoint", o [ ("chunks", `List (List.map (fun c -> s (String.make 64 c)) chunks)) ]) ]));
        (* A new checkpoint can land in the same directory timestamp tick. *)
        List.iter
          (fun dir -> set_mtime (Filename.concat vibe dir) 1_790_001_000.)
          [ "generations"; "chunks" ]
      in
      chunk 'a' [ "vibe one"; "a vibe line about tapir" ];
      generation 1 [ 'a' ];
      Alcotest.(check (list string)) "vibe: a chunk's text" [ "vibe:" ^ vibe_id ] (found "tapir");
      chunk 'b' [ "a later vibe line about pangolin" ];
      generation 2 [ 'a'; 'b' ];
      Alcotest.(check (list string)) "vibe: a new chunk" [ "vibe:" ^ vibe_id ] (found "pangolin");
      chunk 'd' [ "vibe rewritten about narwhal" ];
      generation 3 [ 'd' ];
      Alcotest.(check (list string)) "vibe: the new checkpoint" [ "vibe:" ^ vibe_id ] (found "narwhal");
      Alcotest.(check (list string)) "vibe: a dropped chunk's text gone" [] (found "pangolin");
      (* The manifest can reach disk before its last chunk. Keep the same
         directory stamps even when that chunk becomes readable. *)
      generation 4 [ 'd'; 'e' ];
      Alcotest.(check (list string)) "vibe: pending chunk" [] (found "wombat");
      chunk 'e' [ "a late chunk about wombat" ];
      set_mtime (Filename.concat vibe "chunks") 1_790_001_000.;
      Alcotest.(check (list string)) "vibe: late chunk" [ "vibe:" ^ vibe_id ] (found "wombat");
      generation 5 [ 'e' ];
      Alcotest.(check (list string)) "vibe: removal without addition" [] (found "narwhal");
      Alcotest.(check (list string)) "vibe: retained chunk" [ "vibe:" ^ vibe_id ] (found "wombat"))

let test_db_failure_stops_the_helper_and_the_index_answers () =
  with_db (fun h idx db ->
      ignore (put_claude h);
      ignore (I.refresh idx);
      Alcotest.(check bool) "ready" true (Db.ready db);
      Inproc.fail_next := true;
      ignore (I.listing idx ~since:None);
      Alcotest.(check bool)
        "a failed read is not fatal for the answer" true
        (List.length (items idx) = 1);
      ignore (put_claude ~id:sid2 h);
      ignore (I.refresh idx);
      Alcotest.(check bool) "not ready after a failure" false (Db.ready db);
      Alcotest.(check int)
        "the index still lists both" 2
        (List.length (items idx));
      let started = !Inproc.started in
      ignore (I.refresh idx);
      Alcotest.(check int)
        "no new start inside the retry window" started !Inproc.started;
      clock := !clock +. Mesh_history_db_sync.db_retry +. 1.;
      ignore (put_claude ~id:"0a1b2c3d-1111-2222-3333-444455558888" h);
      ignore (I.refresh idx);
      Alcotest.(check bool) "started again, mirrors again" true (Db.ready db);
      clock := !clock +. 1.)

let test_no_helper_waits_five_minutes () =
  with_db (fun h idx db ->
      Inproc.available := false;
      ignore (put_claude h);
      ignore (I.refresh idx);
      Alcotest.(check bool) "never ready" false (Db.ready db);
      Alcotest.(check int) "the index answers" 1 (List.length (items idx)))

let test_quarantine_keeps_the_newest_set () =
  with_home (fun h ->
      mkdir_p h.cache;
      let base = Filename.concat h.cache "history.sqlite" in
      List.iter
        (fun s -> write (base ^ ".corrupt-" ^ s) "x")
        [
          "20260101-000000";
          "20260101-000000-wal";
          "20260301-120000";
          "20260301-120000-shm";
          "20260201-000000";
        ];
      Mesh_history_db_sync.purge_quarantined base;
      let left =
        List.sort compare
          (List.filter
             (fun n -> String.length n > 17)
             (Array.to_list (Sys.readdir h.cache)))
      in
      Alcotest.(check (list string))
        "only the newest"
        [
          "history.sqlite.corrupt-20260301-120000";
          "history.sqlite.corrupt-20260301-120000-shm";
        ]
        left)

let test_pieces () =
  Alcotest.(check (list string))
    "short text" [ "a b" ]
    (Mesh_history_db_sync.pieces "  a b  ");
  Alcotest.(check (list string)) "empty" [] (Mesh_history_db_sync.pieces "   ");
  let long =
    String.concat " " (List.init 1200 (fun i -> Printf.sprintf "w%03d" i))
  in
  let ps = Mesh_history_db_sync.pieces long in
  Alcotest.(check bool)
    "cut at a space, each at most 4000" true
    (List.length ps > 1 && List.for_all (fun p -> String.length p <= 4000) ps);
  Alcotest.(check string) "nothing lost" long (String.concat " " ps)

let test_a_transcript_unlinked_during_parse_is_not_published () =
  with_home (fun h ->
      let put_copilot id =
        let path =
          Filename.concat h.dir (".copilot/session-state/" ^ id ^ "/events.jsonl")
        in
        write path
          (Printf.sprintf
             {|{"type":"session.start","timestamp":"2026-10-01T10:00:00Z","data":{"sessionId":"%s"}}
{"id":"m1","type":"user.message","data":{"content":"Hello"}}
|}
             id);
        path
      in
      let transcript = put_copilot sid in
      let survivor = put_copilot sid2 in
      let workspace =
        Filename.concat (Filename.dirname transcript) "workspace.yaml"
      in
      (* The parser opens the workspace only after reading the transcript.
         A FIFO writer can unlink the transcript before releasing the reader. *)
      Unix.mkfifo workspace 0o600;
      let report = Filename.concat h.dir "scan.json" in
      match Unix.fork () with
      | 0 ->
          Sys.set_signal Sys.sigalrm Sys.Signal_default;
          ignore (Unix.alarm 20);
          let published = ref [] in
          let mirror =
            {
              I.no_mirror with
              sync_one = (fun path _ -> published := `String path :: !published);
            }
          in
          let idx = I.create ~mirror (env h) in
          ignore (I.refresh idx);
          write report
            (Yojson.Safe.to_string
               (`Assoc
                  [
                    ("ids", `List (ids idx));
                    ("published", `List !published);
                    ("failed_files", `Int (I.failed_file_count idx));
                  ]));
          Unix._exit 0
      | pid ->
          let reaped = ref false in
          Fun.protect
            ~finally:(fun () ->
              if not !reaped then (
                (try Unix.kill pid Sys.sigkill with
                | Unix.Unix_error (Unix.ESRCH, _, _) -> ());
                ignore (Unix.waitpid [] pid)))
            (fun () ->
              let deadline = Unix.gettimeofday () +. 10. in
              let rec connect () =
                match
                  Unix.openfile workspace [ Unix.O_WRONLY; Unix.O_NONBLOCK ] 0
                with
                | fd -> fd
                | exception Unix.Unix_error (Unix.ENXIO, _, _) ->
                    if Unix.gettimeofday () >= deadline then
                      Alcotest.fail "scan did not reach the workspace reader";
                    Unix.sleepf 0.01;
                    connect ()
              in
              let writer = connect () in
              Fun.protect
                ~finally:(fun () -> Unix.close writer)
                (fun () -> Unix.unlink transcript);
              let _, status = Unix.waitpid [] pid in
              reaped := true;
              if status <> Unix.WEXITED 0 then
                Alcotest.fail "scan child did not exit successfully";
              let scan = Yojson.Safe.from_file report in
              Alcotest.check jstr "no parser failure" (`Int 0)
                (field "failed_files" scan);
              Alcotest.check jstr "only the surviving session is listed"
                (`List [ `String sid2 ]) (field "ids" scan);
              Alcotest.check jstr "only the surviving transcript reaches the mirror"
                (`List [ `String survivor ]) (field "published" scan)))

let () =
  Random.self_init ();
  Alcotest.run "history"
    [
      ( "index",
        [
          Alcotest.test_case "incremental parse" `Quick
            test_refresh_indexes_and_reads_only_appended_lines;
          Alcotest.test_case "malformed lines" `Quick
            test_malformed_lines_are_skipped;
          Alcotest.test_case "failed parse keeps previous entry" `Quick
            test_file_parse_failure_preserves_the_previous_entry;
          Alcotest.test_case "cache" `Quick test_cache_is_private_and_reloaded;
          Alcotest.test_case "cache parents" `Quick
            test_cache_parents_are_created;
          Alcotest.test_case "cache write failure" `Quick
            test_cache_write_failure_does_not_break_refresh;
          Alcotest.test_case "account roots are added and removed" `Quick
            test_account_roots_are_added_and_removed;
          Alcotest.test_case "a stopped scan can restart" `Quick
            test_stopped_scan_can_restart;
          Alcotest.test_case "a failed step does not end the scan" `Quick
            test_non_file_failure_does_not_end_the_scan;
          Alcotest.test_case "a failed source scan keeps the index" `Quick
            test_a_failed_source_scan_keeps_the_index;
          Alcotest.test_case "listing deltas" `Quick test_listing_deltas;
          Alcotest.test_case "poll before loading the cache" `Quick
            test_poll_before_cache_load;
          Alcotest.test_case "delete" `Quick test_delete;
          Alcotest.test_case "deleting a vanished file drops its stale entry"
            `Quick test_delete_of_a_vanished_file;
          Alcotest.test_case "failed file" `Quick
            test_a_failed_file_is_counted_and_skipped;
          Alcotest.test_case "a transcript unlinked during parsing is not published"
            `Quick test_a_transcript_unlinked_during_parse_is_not_published;
          Alcotest.test_case "search helpers" `Quick test_search_helpers;
        ] );
      ( "codex",
        [
          Alcotest.test_case "response-only messages" `Quick
            test_codex_response_messages;
          Alcotest.test_case "dual-format messages in both orders" `Quick
            test_codex_pairs_both_orders;
          Alcotest.test_case "dual-format message survives cache reload" `Quick
            test_codex_pair_survives_reload;
          Alcotest.test_case "stale cache is rebuilt" `Quick
            test_old_codex_cache_is_reparsed;
          Alcotest.test_case "embedded parent cannot replace child identity"
            `Quick test_codex_subagent_keeps_its_identity;
        ] );
      ( "opencode",
        [
          Alcotest.test_case "settling" `Quick
            test_opencode_settles_the_newest_message_only_when_idle;
          Alcotest.test_case "store gone or locked" `Quick
            test_opencode_store_gone_or_locked;
          Alcotest.test_case "failed read keeps previous conversation" `Quick
            test_opencode_read_failure_preserves_the_previous_entry;
          Alcotest.test_case "store closed when a callback raises" `Quick
            test_opencode_store_is_closed_when_a_callback_raises;
          Alcotest.test_case "search: cancellation before open" `Quick
            test_opencode_search_checks_cancellation_before_opening;
          Alcotest.test_case "change key of odd dates" `Quick
            test_opencode_change_key_of_odd_dates;
        ] );
      ( "db",
        [
          Alcotest.test_case "mirrors the index" `Quick
            test_db_mirrors_the_index;
          Alcotest.test_case "carries the text of every agent" `Quick
            test_db_carries_every_agent;
          Alcotest.test_case "failure and retry" `Quick
            test_db_failure_stops_the_helper_and_the_index_answers;
          Alcotest.test_case "no helper" `Quick
            test_no_helper_waits_five_minutes;
          Alcotest.test_case "quarantine" `Quick
            test_quarantine_keeps_the_newest_set;
          Alcotest.test_case "pieces" `Quick test_pieces;
        ] );
    ]
