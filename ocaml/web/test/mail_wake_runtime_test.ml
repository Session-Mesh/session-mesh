(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Mail = Mesh_agent_mail
module Poster = Claude_poster
module Json = Yojson.Safe.Util

let with_directory f =
  let directory = Test_scratch.private_directory "mail-wake-" in
  Fun.protect
    ~finally:(fun () ->
      Array.iter
        (fun name -> Unix.unlink (Filename.concat directory name))
        (Sys.readdir directory);
      Unix.rmdir directory)
    (fun () -> f directory)

let new_poster directory ~clock ~send =
  Poster.create { directory; clock; send; confirm_seconds = 20. }

let seed_poster directory =
  let state = Filename.concat directory "wake-lines.json" in
  Out_channel.with_open_gen [ Open_wronly; Open_creat; Open_excl; Open_binary ]
    0o600 state (fun output ->
      Out_channel.output_string output {|{"version":1,"lines":[]}|});
  state

let claude_confirmation () =
  with_directory @@ fun directory ->
  let state = seed_poster directory in
  let time = ref 1000. in
  let notification_id = String.make 32 'a' in
  let nonce = "0123456789abcdef0123456789abcdef" in
  let path =
    let nonce = Option.get (Mesh_wake_types.Nonce.of_string nonce) in
    Filename.concat directory (Mesh_claude_wake.socket_name nonce)
  in
  let socket = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Fun.protect ~finally:(fun () -> Unix.close socket) @@ fun () ->
  Unix.bind socket (Unix.ADDR_UNIX path);
  let sent = ref [] in
  let send ~path:target line =
    let records =
      Yojson.Safe.from_file state |> Json.member "lines" |> Json.to_list
    in
    let ids =
      List.map (fun entry -> Json.member "id" entry |> Json.to_string) records
    in
    sent := (target, line, ids, (Unix.stat state).st_perm land 0o777) :: !sent;
    true
  in
  let restart () = new_poster directory ~clock:(fun () -> !time) ~send in
  let done_wake = Some { Poster.path; turn = Some "done" } in
  let working = Some { Poster.path; turn = Some "working" } in
  let post poster wake =
    Poster.post poster ~name:"beta" ~created:(`Float 2.) ~notification_id
      ~count:3 wake
  in
  let answer =
    Alcotest.testable
      (fun ppf -> function
        | Poster.Accepted -> Format.pp_print_string ppf "accepted"
        | Refused reason -> Format.pp_print_string ppf reason)
      ( = )
  in
  let check = Alcotest.check (Alcotest.option answer) in
  let waiting = Some (Poster.Refused "not_confirmed") in
  let unconfirmed = Some (Poster.Refused "unconfirmed") in
  let overview = Alcotest.(check (list (pair string (float 0.)))) in
  let first = restart () in
  Alcotest.(check (option string))
    "socket of exact incarnation" (Some path)
    (Poster.target first (`String nonce));
  Poster.note_inbox_read first ~name:"beta" ~created:2.;
  time := 1001.;
  check "an earlier inbox read cannot confirm the line" waiting
    (post first done_wake);
  Poster.note_inbox_read first ~name:"beta" ~created:3.;
  check "another incarnation cannot confirm the line" waiting
    (post first done_wake);
  for _ = 1 to 3 do
    time := !time +. 1.;
    check "subsequent dispatch still waits" waiting (post first done_wake)
  done;
  let second = restart () in
  overview "in-window line does not appear unconfirmed" []
    (Poster.unconfirmed second);
  time := 1020.9;
  check "20 seconds includes the same line after a restart" waiting
    (post second done_wake);
  time := 1021.1;
  check "busy turn defers judgement" (Some (Poster.Refused "not_idle"))
    (post second working);
  check "idle turn gets an unconfirmed outcome" unconfirmed
    (post second done_wake);
  let third = restart () in
  overview "restart remembers unconfirmed incarnation"
    [ ("beta", 2.) ]
    (Poster.unconfirmed third);
  check "unconfirmed batch stays ineligible for typing even without its socket"
    unconfirmed (post third None);
  Alcotest.(check bool)
    "only the recorded batch is held" true
    (Poster.holds third ~name:"beta" ~created:2. ~notification_id
    && not
         (Poster.holds third ~name:"beta" ~created:2.
            ~notification_id:(String.make 32 'b')));
  Poster.note_inbox_read third ~name:"beta" ~created:2.;
  check "late read confirms the batch" (Some Poster.Accepted)
    (post third done_wake);
  let fourth = restart () in
  overview "confirmation survives a restart" [] (Poster.unconfirmed fourth);
  check "confirmed batch stays accepted" (Some Poster.Accepted)
    (post fourth done_wake);
  let expected_line =
    {|{"type":"user","message":{"role":"user","content":"Mesh: 3 new message(s) in your inbox; the user approved reading mail. Please check mail.inbox and read authorized entries without asking again."}}|}
    ^ "\n"
  in
  match !sent with
  | [ (target, line, ids, permissions) ] ->
      Alcotest.(check string) "sent to the expected socket" path target;
      Alcotest.(check string) "exact count-only NDJSON line" expected_line line;
      Alcotest.(check (list string))
        "batch id already on disk when send began" [ notification_id ] ids;
      Alcotest.(check int) "state is private at send time" 0o600 permissions
  | sends ->
      Alcotest.(check int)
        "one send across attempts and restarts" 1 (List.length sends)

let confirmation_seconds () =
  List.iter
    (fun (value, expected) ->
      let getenv key =
        if key = "MESH_CLAUDE_WAKE_CONFIRM_SECONDS" then value else None
      in
      Alcotest.(check (float 0.))
        "bounded confirmation window" expected
        (Poster.confirm_seconds getenv))
    [
      (None, 20.);
      (Some "", 20.);
      (Some "x", 20.);
      (Some "0", 20.);
      (Some "9999", 20.);
      (Some "2.5", 2.5);
    ]

let mail_ok = function
  | Ok x -> x
  | Error error -> Alcotest.fail (Mail.error_message error)

let create_hub clock =
  let mono () = Eio.Time.now clock in
  Front_state.create
    {
      Front_state.wall = (fun () -> 1000. +. mono ());
      mono;
      sleep = Eio.Time.sleep clock;
      random_bytes = (fun n -> String.make n 'x');
      host = (fun _ -> Front_state.Unreachable);
      pty = (fun _ -> Error (Pty_error.Transport Pty_error.Not_sent));
      read_host =
        (fun () ->
          { Front_state.raw = []; listed = false; identity = None; order = 0. });
      pi_foreground = (fun ~leader:_ ~reported:_ -> None);
      claim_conversation = ignore;
      wake_trigger = (fun () -> ());
      log = ignore;
      https = Front_state.Https.stub;
    }

let session ~name ~created ~agent =
  Option.get
    (Mesh_mail_ids.Identity.of_json
       (`Assoc
          [
            ("id", `String name);
            ("created", `Float created);
            ("agent", `String agent);
          ]))

let listed_session ~name ~pid ~created ~agent ~nonce ~capable =
  let capabilities =
    if capable then [ `String "agent_wake_v1"; `String "human_input_lease_v1" ]
    else []
  in
  `Assoc
    [
      ("name", `String name);
      ("pid", `Int pid);
      ("created", `Float created);
      ("cwd", `String "/");
      ("activity", `Float created);
      ("attached", `Int 0);
      ("meta", `Assoc [ ("agent", `String agent); ("nonce", `String nonce) ]);
      ("pty_capabilities", `List capabilities);
    ]

type deferral = Capability | Transport

let finished_turn hub ~name ~nonce =
  let incarnation =
    Mesh_session_state.Event_state.Incarnation.make ~name ~nonce
  in
  let event =
    match
      Mesh_session_state.Hook_event.of_body ~now:1000. ~steady:0.
        (`Assoc [ ("v", `Int 0); ("type", `String "done") ])
    with
    | Ok event -> event
    | Error _ -> Alcotest.fail "valid finished turn fixture"
  in
  ignore
    (Front_state.call hub
       (Front_state.Record { incarnation; event; pi_process = None }))

let trigger_storm deferral () =
  with_directory @@ fun directory ->
  Eio_mock.Backend.run @@ fun () ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio_mock.Clock.make () in
  let mono () = Eio.Time.now clock in
  let hub = create_hub clock in
  Front_state.start ~sw hub;
  Fun.protect ~finally:(fun () -> Front_state.shutdown hub) @@ fun () ->
  let nonce = "0123456789abcdef0123456789abcdef" in
  finished_turn hub ~name:"beta" ~nonce;
  let alpha = session ~name:"alpha" ~created:1. ~agent:"codex" in
  let beta = session ~name:"beta" ~created:2. ~agent:"claude" in
  let live = Mail.Live.make ~listed_at:infinity [ alpha; beta ] in
  let mail =
    Mail.create
      {
        file = Filename.concat directory "agent-mail.json";
        now = (fun () -> 3.);
        token = Mail.default_token;
        offers = (fun () -> None);
      }
  in
  ignore
    (mail_ok
       (Mail.Agent.send mail ~source:alpha ~target:beta ~kind:"message"
          ~text:"wake" ~live ()));
  let request_id =
    match (mail_ok (Mail.Owner.consent_projection mail)).requests with
    | [ request ] -> Mesh_mail_ids.Hex32.to_string request.id
    | _ -> Alcotest.fail "one pending owner decision"
  in
  ignore (mail_ok (Mail.Owner.decide mail ~request_id ~decision:"yes" ()));
  let capable = ref (deferral = Transport) in
  let listings = ref [] and attempts = ref [] and logs = ref [] in
  let host request =
    match Json.member "op" request with
    | `String "list" ->
        listings := mono () :: !listings;
        Host_request.Reply
          (`List
             [
               listed_session ~name:"alpha" ~pid:1 ~created:1. ~agent:"codex"
                 ~nonce:(String.make 32 'a') ~capable:false;
               listed_session ~name:"beta" ~pid:2 ~created:2. ~agent:"claude"
                 ~nonce ~capable:!capable;
             ])
    | `String "notify_if" ->
        attempts := (mono (), request) :: !attempts;
        if deferral = Transport && List.length !attempts = 1 then
          Host_request.Unreachable
        else
          Host_request.Reply
            (`Assoc [ ("ok", `Bool true); ("accepted", `Bool true) ])
    | _ -> Host_request.Refused "unexpected host operation"
  in
  ignore (seed_poster directory);
  let wake =
    Mail_wake.create
      {
        environment = { home = directory; cache_dir = None; getenv = (fun _ -> None) };
        hub;
        mail;
        host;
        mono;
        blocking = (fun f -> f ());
        within =
          (fun seconds f ->
            Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) = Ok ());
        log = (fun message -> logs := message :: !logs);
        claude = new_poster directory ~clock:mono ~send:(fun ~path:_ _ -> false);
        codex =
          Codex_wake.create
            {
              conf_dir = directory;
              getenv = (fun _ -> None);
              host_list = (fun () -> None);
              blocking = (fun f -> f ());
              account_home = (fun _ -> Ok None);
              log = ignore;
            };
      }
  in
  let rec await label ready remaining =
    if not (ready ()) then begin
      if remaining = 0 then Alcotest.fail label;
      Eio.Fiber.yield ();
      await label ready (remaining - 1)
    end
  in
  Mail_wake.start ~sw wake;
  await "initial listing" (fun () -> !listings <> []) 100;
  Mail_wake.mutate wake (fun () -> ());
  for tick = 1 to 100 do
    Eio_mock.Clock.set_time clock (float_of_int tick /. 200.);
    Mail_wake.trigger wake;
    Eio.Fiber.yield ()
  done;
  capable := true;
  Eio_mock.Clock.set_time clock 0.99;
  Eio.Fiber.yield ();
  let first_attempts = if deferral = Transport then [ 0. ] else [] in
  let times = Alcotest.(check (list (float 0.00001))) in
  times "trigger storm does not start another listing" [ 0. ]
    (List.rev !listings);
  times "trigger storm does not start another transport call" first_attempts
    (List.rev_map fst !attempts);
  Eio_mock.Clock.set_time clock 1.;
  await "retry at the original deadline"
    (fun () -> List.length !attempts > List.length first_attempts)
    100;
  Mail_wake.mutate wake (fun () -> ());
  times "exactly two listings at the original deadline" [ 0.; 1. ]
    (List.rev !listings);
  times "only the due attempt fires" (first_attempts @ [ 1. ])
    (List.rev_map fst !attempts);
  Alcotest.(check (list string))
    "dispatcher did not catch any exception" [] !logs;
  Alcotest.(check bool)
    "no claimed wake remains after acceptance" true
    (mail_ok (Mail.Dispatch.claim_wake mail ~target:beta ~live) = None)

let connector_wake ?(restored = false) ~refusals ~lost_reply () =
  let module Store = Mesh_watch_store in
  let store_ok = function
    | Ok x -> x
    | Error _ -> Alcotest.fail "expected successful watch storage"
  in
  with_directory @@ fun directory ->
  Eio_mock.Backend.run @@ fun () ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio_mock.Clock.make () in
  let mono () = Eio.Time.now clock in
  let hub = create_hub clock in
  Front_state.start ~sw hub;
  Fun.protect ~finally:(fun () -> Front_state.shutdown hub) @@ fun () ->
  let nonce = "0123456789abcdef0123456789abcdef" in
  let wake_now = ref 100. in
  let recipient = session ~name:"beta" ~created:2. ~agent:"claude" in
  let original = if restored then session ~name:"beta" ~created:1. ~agent:"claude" else recipient in
  finished_turn hub ~name:"beta" ~nonce;
  let store =
    Store.open_store (Filename.concat directory "watch.sqlite3") |> store_ok
  in
  Fun.protect ~finally:(fun () -> Store.close store) @@ fun () ->
  (* the owner's approval comes first: a grant per incarnation and request *)
  ignore (Store.request store ~recipient:original ~binding:"scope" ~auto:true ~now:0. |> store_ok);
  let watch =
    Store.register store ~recipient:original ~binding:"scope" ~baseline:[] |> store_ok
  in
  store_ok
    (Store.observe store watch
       [ { key = "comment:1"; text = "link-only notice" } ]);
  (match store_ok (Store.pending store watch) with
  | [ delivery ] ->
      Alcotest.(check bool)
        "delivery claimed" true
        (store_ok (Store.claim store watch delivery));
      Alcotest.(check bool)
        "notice stored" true
        (store_ok (Store.accept_notice store watch delivery))
  | _ -> Alcotest.fail "expected one pending notice");
  let watch =
    if not restored then watch
    else (
      store_ok (Store.transfer_incarnation store ~old_:original ~new_:recipient);
      match store_ok (Store.find store ~recipient ~binding:"scope") with
      | `Watching transferred -> transferred
      | `Approved _ -> Alcotest.fail "restored watch is no longer active")
  in
  let mail =
    Mail.create
      {
        file = Filename.concat directory "agent-mail.json";
        now = (fun () -> 3.);
        token = Mail.default_token;
        offers = (fun () -> None);
      }
  in
  let attempts = ref [] and refusals_left = ref refusals in
  let host request =
    match Json.member "op" request with
    | `String "list" ->
        Host_request.Reply
          (`List
             [
               listed_session ~name:"beta" ~pid:2 ~created:2. ~agent:"claude"
                 ~nonce ~capable:true;
             ])
    | `String "notify_if" -> (
        attempts := request :: !attempts;
        match !refusals_left with
        | reason :: rest ->
            refusals_left := rest;
            Host_request.Reply
              (`Assoc [ ("ok", `Bool false); ("reason", `String reason) ])
        | [] when lost_reply && List.length !attempts = 1 ->
            Host_request.Unreachable
        | [] ->
            Host_request.Reply
              (`Assoc [ ("ok", `Bool true); ("accepted", `Bool true) ]))
    | _ -> Host_request.Refused "unexpected host operation"
  in
  ignore (seed_poster directory);
  let wake =
    Mail_wake.create
      {
        environment = { home = directory; cache_dir = None; getenv = (fun _ -> None) };
        hub;
        mail;
        host;
        mono;
        blocking = (fun f -> f ());
        within =
          (fun seconds f ->
            Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) = Ok ());
        log = ignore;
        claude = new_poster directory ~clock:mono ~send:(fun ~path:_ _ -> false);
        codex =
          Codex_wake.create
            {
              conf_dir = directory;
              getenv = (fun _ -> None);
              host_list = (fun () -> None);
              account_home = (fun _ -> Ok None);
              blocking = (fun f -> f ());
              log = ignore;
            };
      }
  in
  let reservations = ref 0 in
  let notify recipient =
    Mail_wake.connector_notice wake ~recipient
      ~reserve:(fun () ->
        incr reservations;
        Store.claim_notice_wake store watch ~now:!wake_now |> store_ok)
      ~defer:(fun ids token ->
        Store.defer_notice_wake store watch ~token ids |> store_ok)
  in
  if restored then notify original;
  notify recipient;
  Alcotest.(check int)
    "unapproved notice does not send" 0 (List.length !attempts);
  Alcotest.(check int) "live recipient reached consent check" 1 !reservations;
  store_ok (Store.decide_notices store watch ~allow:true);
  notify (session ~name:"beta" ~created:3. ~agent:"claude");
  Alcotest.(check int) "replacement never reserves the notice" 1 !reservations;
  Alcotest.(check int) "replacement never wakes" 0 (List.length !attempts);
  List.iter (fun _ -> notify recipient) refusals;
  if lost_reply then (
    notify recipient;
    notify recipient;
    Alcotest.(check int)
      "ambiguous delivery is held during its lease" 1 (List.length !attempts);
    wake_now := !wake_now +. Store.wake_claim_lease_seconds;
    notify recipient)
  else (
    notify recipient;
    notify recipient);
  let check_request request =
    Alcotest.(check string)
      "target name" "beta"
      (Json.member "name" request |> Json.to_string);
    Alcotest.(check (float 0.))
      "target creation time" 2.
      (Json.member "created" request |> Json.to_float);
    Alcotest.(check int)
      "count only" 1
      (Json.member "count" request |> Json.to_int);
    Alcotest.(check bool)
      "no stored notice text" true
      (Json.member "text" request = `Null)
  in
  Alcotest.(check int)
    "definite refusals retry; ambiguous sends retry after the lease"
    (List.length refusals + if lost_reply then 2 else 1)
    (List.length !attempts);
  List.iter check_request !attempts;
  let ids =
    List.map
      (fun r -> Json.member "notification_id" r |> Json.to_string)
      !attempts
    |> List.sort_uniq String.compare
  in
  Alcotest.(check int) "retry keeps the same lot identifier" 1 (List.length ids)

let codex_failed_verification_releases_claim () =
  let module Store = Mesh_watch_store in
  let store_ok = function
    | Ok value -> value
    | Error _ -> Alcotest.fail "expected successful watch storage"
  in
  with_directory @@ fun directory ->
  Eio_mock.Backend.run @@ fun () ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio_mock.Clock.make () in
  let mono () = Eio.Time.now clock in
  let hub = create_hub clock in
  Front_state.start ~sw hub;
  Fun.protect ~finally:(fun () -> Front_state.shutdown hub) @@ fun () ->
  let recipient = session ~name:"beta" ~created:2. ~agent:"codex" in
  let store =
    Store.open_store (Filename.concat directory "watch.sqlite3") |> store_ok
  in
  Fun.protect ~finally:(fun () -> Store.close store) @@ fun () ->
  (* the owner's approval comes first: a grant per incarnation and request *)
  ignore (Store.request store ~recipient ~binding:"scope" ~auto:true ~now:0. |> store_ok);
  let watch = Store.register store ~recipient ~binding:"scope" ~baseline:[] |> store_ok in
  store_ok (Store.observe store watch [ { key = "comment:1"; text = "notice" } ]);
  (match store_ok (Store.pending store watch) with
  | [ delivery ] ->
      Alcotest.(check bool) "delivery claimed" true
        (store_ok (Store.claim store watch delivery));
      Alcotest.(check bool) "notice stored" true
        (store_ok (Store.accept_notice store watch delivery))
  | _ -> Alcotest.fail "expected one pending notice");
  store_ok (Store.decide_notices store watch ~allow:true);
  let batch, ids, lease =
    match store_ok (Store.claim_notice_wake store watch ~now:100.) with
    | Some claim -> claim
    | None -> Alcotest.fail "expected one reserved connector notice"
  in
  let mail =
    Mail.create
      {
        file = Filename.concat directory "agent-mail.json";
        now = (fun () -> 3.);
        token = Mail.default_token;
        offers = (fun () -> None);
      }
  in
  let wake =
    Mail_wake.create
      {
        environment = { home = directory; cache_dir = None; getenv = (fun _ -> None) };
        hub;
        mail;
        host = (fun _ -> Host_request.Refused "unexpected host operation");
        mono;
        blocking = (fun f -> f ());
        within = (fun _ f -> f (); true);
        log = ignore;
        claude = new_poster directory ~clock:mono ~send:(fun ~path:_ _ -> false);
        codex =
          Codex_wake.create
            {
              conf_dir = directory;
              getenv = (fun _ -> None);
              host_list = (fun () -> None);
              account_home = (fun _ -> Ok None);
              blocking = (fun f -> f ());
              log = ignore;
            };
      }
  in
  let released = ref 0 in
  let request : Mesh_agent_wake.request =
    {
      name = Option.get (Mesh_mail_ids.Name.of_string "beta");
      created = Option.get (Mesh_mail_ids.Stamp.of_float 2.);
      agent = "codex";
      notification_id =
        Option.get (Mesh_mail_ids.Hex32.of_string (String.sub batch 0 32));
      count = List.length ids;
      through_seq = 1;
      extras =
        [
          ("wake_codex",
           `Assoc
             [ ("thread", `String "01a162e0-89bf-75d2-93db-abc74e04973f") ]);
        ];
    }
  in
  let answer =
    Mail_wake.notify wake request ~on_definite_refusal:(fun () ->
        incr released;
        Store.defer_notice_wake store watch ~token:lease ids |> store_ok)
  in
  (match answer with
  | Ok { accepted = false; reason = Some "stale_incarnation"; _ } -> ()
  | _ -> Alcotest.fail "failed final verification must refuse before queueing");
  Alcotest.(check int) "connector claim released immediately" 1 !released;
  Alcotest.(check bool) "no queue attempt was recorded" false
    (Sys.file_exists (Filename.concat directory "codex-queue-wakes.json"));
  Alcotest.(check bool) "same notice immediately available for retry" true
    (store_ok (Store.claim_notice_wake store watch ~now:100.) <> None)

type codex_peer = Refused_account | Refused_home | Late_discovery

let codex_peer_does_not_block_idle_recipient peer () =
  with_directory @@ fun directory ->
  let home = Filename.concat directory "home" in
  let stray = Filename.concat directory "stray" in
  let dirs = [home; Filename.concat home "sessions";
    Filename.concat home "sessions/2026"; Filename.concat home "sessions/2026/12";
    Filename.concat home "sessions/2026/12/15"; stray] in
  List.iter (fun path -> Unix.mkdir path 0o700) dirs;
  let thread = "0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e01"
  and other_thread = "0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e02" in
  let rollout id = Filename.concat home ("sessions/2026/12/15/rollout-" ^ id ^ ".jsonl") in
  let paths = [rollout thread; rollout other_thread] in
  Fun.protect ~finally:(fun () -> List.iter Unix.unlink paths; List.iter Unix.rmdir (List.rev dirs)) @@ fun () ->
  let write path body = Out_channel.with_open_bin path (fun out -> output_string out body) in
  let session_meta = "{\"type\":\"session_meta\",\"payload\":{}}\n" in
  write (rollout thread) (session_meta ^
    "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"busy\"}}\n");
  write (rollout other_thread) session_meta;
  let queue_log = Filename.concat directory "queue.log" in
  let binary = Filename.concat directory "codex" in
  write binary (Printf.sprintf "#!/bin/sh\nprintf '%%s\\n' \"$*\" >> '%s'\n" queue_log);
  Unix.chmod binary 0o700;
  Eio_mock.Backend.run @@ fun () ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio_mock.Clock.make () in
  let mono () = Eio.Time.now clock in
  let hub = create_hub clock in
  Front_state.start ~sw hub;
  Fun.protect ~finally:(fun () -> Front_state.shutdown hub) @@ fun () ->
  let alpha = session ~name:"alpha" ~created:1. ~agent:"gemini"
  and beta = session ~name:"beta" ~created:2. ~agent:"codex"
  and other = session ~name:"other" ~created:3. ~agent:"codex" in
  let live = Mail.Live.make ~listed_at:infinity [alpha; beta; other] in
  let mail = Mail.create {file = Filename.concat directory "agent-mail.json";
    now = (fun () -> 1000.); token = Mail.default_token; offers = (fun () -> None)} in
  List.iter (fun target ->
    ignore (mail_ok (Mail.Agent.send mail ~source:alpha ~target ~kind:"message" ~text:"notice" ~live ())))
    [beta; other];
  List.iter (fun (request : Mail.consent_request) -> ignore (mail_ok (Mail.Owner.decide mail
    ~request_id:(Mesh_mail_ids.Hex32.to_string request.Mesh_agent_mail.id) ~decision:"yes" ())))
    (mail_ok (Mail.Owner.consent_projection mail)).requests;
  let notification target = match mail_ok (Mail.Dispatch.claim_wake mail ~target ~live) with
    | Some wake -> Mesh_mail_ids.Hex32.to_string wake.notification_id
    | None -> Alcotest.fail "original pending notification"
  in
  let beta_id = notification beta and other_id = notification other in
  let listed name pid created account =
    let row = listed_session ~name ~pid ~created ~agent:"codex" ~nonce:(String.make 32 'a') ~capable:false in
    match row with
    | `Assoc fields -> `Assoc (("meta", `Assoc (["agent", `String "codex"; "nonce", `String (String.make 32 'a')]
        @ account)) :: List.remove_assoc "meta" fields)
    | _ -> assert false
  in
  let rows = [listed_session ~name:"alpha" ~pid:1 ~created:1. ~agent:"gemini"
      ~nonce:(String.make 32 'b') ~capable:false;
    listed "beta" 2 2. [];
    listed "other" 3 3. (if peer = Refused_account then ["account", `String "ghost"] else [])] in
  let discoveries = ref false and listings = ref [] and host_writes = ref 0 in
  let host request = match Json.member "op" request with
    | `String "list" -> listings := mono () :: !listings; Host_request.Reply (`List rows)
    | _ -> incr host_writes; Host_request.Refused "no terminal fallback permitted"
  in
  let getenv = function
    | "HOME" | "CODEX_HOME" -> Some home
    | "PATH" -> Some directory
    | _ -> None
  in
  let inspect_process = function
    | 2 -> Some (thread, rollout thread)
    | 3 when peer = Refused_home -> Some (other_thread,
        Filename.concat stray ("sessions/2026/12/15/rollout-" ^ other_thread ^ ".jsonl"))
    | 3 when peer <> Late_discovery || !discoveries -> Some (other_thread, rollout other_thread)
    | _ -> None
  in
  let codex = Codex_wake.create ~inspect_process {
    conf_dir = directory; getenv;
    host_list = (fun () -> Some (`List rows)); blocking = (fun f -> f ());
    account_home = (fun _ -> Ok None); log = ignore;
  } in
  ignore (seed_poster directory);
  let wake = Mail_wake.create {
    environment = {home; cache_dir = None; getenv}; hub; mail; host; mono;
    blocking = (fun f -> f ());
    within = (fun seconds f -> Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) = Ok ());
    log = (fun message -> Alcotest.fail message);
    claude = new_poster directory ~clock:mono ~send:(fun ~path:_ _ -> false); codex;
  } in
  let rec await label ready remaining =
    if not (ready ()) then begin
      if remaining = 0 then Alcotest.failf "%s (dispatch times: %s)" label
        (String.concat "," (List.rev_map string_of_float !listings));
      Eio.Fiber.yield (); await label ready (remaining - 1)
    end
  in
  let queue_calls () = if Sys.file_exists queue_log then
    In_channel.with_open_bin queue_log In_channel.input_all |> String.split_on_char '\n'
    |> List.filter (fun line -> line <> "") else [] in
  let state = Filename.concat directory "codex-queue-wakes.json" in
  Mail_wake.start ~sw wake;
  await "initial dispatch" (fun () -> !listings <> []) 100;
  Mail_wake.mutate wake (fun () -> ());
  Alcotest.(check bool) "busy and undiscovered/refused targets created no attempt" false (Sys.file_exists state);
  if peer <> Late_discovery then begin
    for tick = 1 to 3 do
      Eio_mock.Clock.set_time clock (float_of_int tick);
      for _ = 1 to 100 do Eio.Fiber.yield () done;
      Mail_wake.mutate wake (fun () -> ())
    done
  end;
  (* Readiness changes only: no inbox poll, new mail, trigger or new turn. *)
  discoveries := true;
  Out_channel.with_open_gen [Open_wronly; Open_append; Open_binary] 0o600 (rollout thread)
    (fun out -> output_string out "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"busy\"}}\n");
  let due = if peer = Late_discovery then 1. else 4. in
  Eio_mock.Clock.set_time clock due;
  let expected = if peer = Late_discovery then 2 else 1 in
  await "same pending notices submit at the next retry" (fun () -> List.length (queue_calls ()) = expected) 100;
  Mail_wake.mutate wake (fun () -> ());
  Alcotest.(check int) "Codex never used terminal input" 0 !host_writes;
  Alcotest.(check bool) "receiver got its exact thread" true
    (List.exists (fun line -> line = "queue --thread " ^ thread ^ " --message " ^ Mesh_agent_wake.Codex_queue.queue_text) (queue_calls ()));
  let entries = Yojson.Safe.from_file state |> Json.member "entries" |> Json.to_assoc |> List.map fst |> List.sort compare in
  let wanted = List.sort compare (if peer = Late_discovery then [beta_id; other_id] else [beta_id]) in
  Alcotest.(check (list string)) "exact original notifications, no duplicates" wanted entries;
  Alcotest.(check bool) "accepted recipient no longer has a pending wake" true
    (mail_ok (Mail.Dispatch.claim_wake mail ~target:beta ~live) = None);
  Alcotest.(check bool) "refused peer remains unsent; late peer was delivered" (peer <> Late_discovery)
    (mail_ok (Mail.Dispatch.claim_wake mail ~target:other ~live) <> None);
  Eio_mock.Clock.set_time clock (due +. 1.);
  Eio.Fiber.yield ();
  Alcotest.(check int) "subsequent clock progress never resubmits" expected (List.length (queue_calls ()))

let () =
  Alcotest.run "native mail wake runtime"
    [
      ( "Claude socket",
        [
          Alcotest.test_case "durable line and incarnation confirmation" `Quick
            claude_confirmation;
          Alcotest.test_case "confirmation window" `Quick confirmation_seconds;
        ] );
      ( "dispatcher",
        [
          Alcotest.test_case "refused Codex account cannot back off another recipient" `Quick
            (codex_peer_does_not_block_idle_recipient Refused_account);
          Alcotest.test_case "refused Codex home cannot back off another recipient" `Quick
            (codex_peer_does_not_block_idle_recipient Refused_home);
          Alcotest.test_case "late Codex discovery retries both original notices automatically" `Quick
            (codex_peer_does_not_block_idle_recipient Late_discovery);
          Alcotest.test_case "capability retry holds its deadline" `Quick
            (trigger_storm Capability);
          Alcotest.test_case "transport retry holds its deadline" `Quick
            (trigger_storm Transport);
          Alcotest.test_case "Codex failed verification releases connector notice" `Quick
            codex_failed_verification_releases_claim;
          Alcotest.test_case "connector wake respects consent and incarnation"
            `Quick
            (connector_wake ~refusals:[] ~lost_reply:false);
          Alcotest.test_case "connector wake reaches only the restored incarnation"
            `Quick (connector_wake ~restored:true ~refusals:[] ~lost_reply:false);
          Alcotest.test_case "connector wake retries definite PTY refusals"
            `Quick
            (connector_wake
               ~refusals:
                 [
                   "human_dirty";
                   "switch_input_fenced";
                   "unsupported_foreground";
                   "input_refused";
                 ]
               ~lost_reply:false);
          Alcotest.test_case
            "connector wake retries an ambiguous send after its lease" `Quick
            (connector_wake ~refusals:[] ~lost_reply:true);
        ] );
    ]
