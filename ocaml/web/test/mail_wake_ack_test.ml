(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Mail = Mesh_agent_mail
module Json = Yojson.Safe.Util

let mail_ok = function
  | Ok value -> value
  | Error error -> Alcotest.fail (Mail.error_message error)

let with_directory f =
  let directory = Test_scratch.private_directory "mail-wake-ack-" in
  Fun.protect
    ~finally:(fun () ->
      Array.iter
        (fun name -> Unix.unlink (Filename.concat directory name))
        (Sys.readdir directory);
      Unix.rmdir directory)
    (fun () -> f directory)

let create_hub clock mono =
  Front_state.create
    {
      wall = (fun () -> 1000.);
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

let finished_turn hub ~name ~nonce ~steady =
  let incarnation =
    Mesh_session_state.Event_state.Incarnation.make ~name ~nonce
  in
  let event =
    match
      Mesh_session_state.Hook_event.of_body ~now:1000. ~steady
        (`Assoc [ ("v", `Int 0); ("type", `String "done") ])
    with
    | Ok event -> event
    | Error _ -> Alcotest.fail "invalid finished turn fixture"
  in
  ignore
    (Front_state.call hub
       (Front_state.Record { incarnation; event; pi_process = None }))

let participant ~name ~agent ~pid ~created ~nonce =
  let created = ("created", `Float created)
  and agent = ("agent", `String agent) in
  let identity =
    match
      Mesh_mail_ids.Identity.of_json
        (`Assoc [ ("id", `String name); created; agent ])
    with
    | Some identity -> identity
    | None -> Alcotest.fail "invalid mail identity fixture"
  in
  let row =
    `Assoc
      [
        ("name", `String name);
        ("pid", `Int pid);
        created;
        ("cwd", `String "/");
        ("activity", `Float 1000.);
        ("attached", `Int 0);
        ("meta", `Assoc [ agent; ("nonce", `String nonce) ]);
        ( "pty_capabilities",
          `List [ `String "agent_wake_v1"; `String "human_input_lease_v1" ] );
      ]
  in
  (identity, row)

let send_approved mail ~source ~target ~live =
  let receipt =
    mail_ok
      (Mail.Agent.send mail ~source ~target ~kind:"message" ~text:"ordered"
         ~live ())
  in
  let request_id =
    match (mail_ok (Mail.Owner.consent_projection mail)).requests with
    | [ request ] -> Mesh_mail_ids.Hex32.to_string request.id
    | _ -> Alcotest.fail "expected one pending owner decision"
  in
  ignore (mail_ok (Mail.Owner.decide mail ~request_id ~decision:"yes" ()));
  receipt

let acknowledge_waits_for_notify () =
  with_directory @@ fun directory ->
  Eio_main.run @@ fun env ->
  let clock = Eio.Stdenv.clock env in
  let start = Eio.Time.now clock in
  let mono () = Eio.Time.now clock -. start in
  Eio.Time.with_timeout_exn clock 10. @@ fun () ->
  Eio.Switch.run @@ fun sw ->
  let hub = create_hub clock mono in
  Front_state.start ~sw hub;
  Fun.protect ~finally:(fun () -> Front_state.shutdown hub) @@ fun () ->
  let beta_nonce = String.make 32 'b' in
  finished_turn hub ~name:"beta" ~nonce:beta_nonce ~steady:(mono ());
  let alpha, alpha_row =
    participant ~name:"alpha" ~agent:"codex" ~pid:1 ~created:1.
      ~nonce:(String.make 32 'a')
  in
  let beta, beta_row =
    participant ~name:"beta" ~agent:"claude" ~pid:2 ~created:2.
      ~nonce:beta_nonce
  in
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
  let receipt = send_approved mail ~source:alpha ~target:beta ~live in
  let id = Mesh_mail_ids.Hex32.to_string receipt.id in
  let notify_entered, enter_notify = Eio.Promise.create () in
  let notify_released, release_notify = Eio.Promise.create () in
  let events = ref [] and logs = ref [] in
  let record event = events := event :: !events in
  let host request =
    match Json.member "op" request with
    | `String "list" -> Host_request.Reply (`List [ alpha_row; beta_row ])
    | `String "notify_if" ->
        record "notify entered";
        Eio.Promise.resolve enter_notify request;
        Eio.Promise.await notify_released;
        record "notify completed";
        Host_request.Reply
          (`Assoc [ ("ok", `Bool false); ("reason", `String "human_dirty") ])
    | _ -> Host_request.Refused "unexpected host operation"
  in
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
        claude =
          Claude_poster.create
            {
              directory = Filename.concat directory "claude-wake";
              confirm_seconds = 20.;
              clock = mono;
              send = (fun ~path:_ _ -> Alcotest.fail "unexpected Claude socket");
            };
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
  Mail_wake.start ~sw wake;
  let notification = Eio.Promise.await notify_entered in
  Alcotest.(check string)
    "notification recipient" "beta"
    (Json.member "name" notification |> Json.to_string);
  Alcotest.(check int)
    "notification reaches the sent message" receipt.seq
    (Json.member "through_seq" notification |> Json.to_int);
  let ack_entered, enter_ack = Eio.Promise.create () in
  let acknowledged =
    Eio.Fiber.fork_promise ~sw (fun () ->
        Eio.Promise.resolve enter_ack ();
        Mail_wake.mutate wake (fun () ->
            record "ack mutates";
            mail_ok (Mail.Agent.acknowledge mail ~target:beta ~ids:[ id ] ~live)))
  in
  Eio.Promise.await ack_entered;
  (* Give the acknowledgement fiber its turn to reach the held mutex. *)
  Eio.Fiber.yield ();
  Alcotest.(check bool)
    "ack waits for the host response" false
    (Eio.Promise.is_resolved acknowledged);
  let inbox_ids () =
    mail_ok (Mail.Agent.inbox mail ~target:beta ~live)
    |> List.map (fun (item : Mail.inbox_entry) ->
        Mesh_mail_ids.Hex32.to_string item.id)
  in
  Alcotest.(check (list string))
    "message while the host is held" [ id ] (inbox_ids ());
  Eio.Promise.resolve release_notify ();
  Alcotest.(check (list string))
    "exact acknowledgement after host refusal" [ id ]
    (Eio.Promise.await_exn acknowledged);
  Alcotest.(check (list string))
    "notification and acknowledgement order"
    [ "notify entered"; "notify completed"; "ack mutates" ]
    (List.rev !events);
  Alcotest.(check (list string))
    "empty inbox after acknowledgement" [] (inbox_ids ());
  Alcotest.(check bool)
    "no wake to claim after acknowledgement" true
    (mail_ok (Mail.Dispatch.claim_wake mail ~target:beta ~live) = None);
  Alcotest.(check (list string)) "dispatcher errors" [] !logs;
  Mail_wake.shutdown wake

let () =
  Alcotest.run "mail wake acknowledgement"
    [
      ( "dispatcher",
        [
          Alcotest.test_case "ack waits for the claimed host notification"
            `Quick acknowledge_waits_for_notify;
        ] );
    ]
