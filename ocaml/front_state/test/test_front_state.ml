(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The hub's owner answers as the state machines it holds would, one request
   at a time, and its loops publish a producer's rounds. *)

module Event_state = Mesh_session_state.Event_state
module Hook_event = Mesh_session_state.Hook_event
module Sessions_state = Mesh_session_state.Sessions_state

let now = 1_700_000_100.

let effects ?(log = fun _ -> ()) ~clock () =
  let mono () = Eio.Time.now clock in
  {
    Front_state.wall = (fun () -> now +. mono ());
    mono;
    sleep = Eio.Time.sleep clock;
    random_bytes = (fun n -> String.make n '\001');
    host = (fun _ -> Front_state.Unreachable);
    pty = (fun _ -> Error (Pty_error.Transport Pty_error.Not_sent));
    read_host =
      (fun () ->
        {
          Front_state.raw =
            [
              `Assoc
                [
                  ("name", `String "a1");
                  ("created", `Float 5.);
                  ("attached", `Int 0);
                ];
            ];
          listed = true;
          identity = Some "1:2";
          order = mono ();
        });
    pi_foreground = (fun ~leader:_ ~reported:_ -> None);
    claim_conversation = (fun _ -> ());
    wake_trigger = (fun () -> ());
    log;
    https = Front_state.Https.stub;
  }

let event ?id kind =
  let body =
    `Assoc
      ([ ("v", `Int 0); ("type", `String kind) ]
      @ match id with Some i -> [ ("id", `String i) ] | None -> [])
  in
  match Hook_event.of_body ~now ~steady:0. body with
  | Ok e -> e
  | Error _ -> Alcotest.fail "event"

let with_hub ?producer f =
  Eio_mock.Backend.run @@ fun () ->
  let clock = Eio_mock.Clock.make () in
  Eio.Switch.run @@ fun sw ->
  let hub = Front_state.create (effects ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t) ()) in
  Front_state.start ~sw ?producer hub;
  Fun.protect ~finally:(fun () -> Front_state.shutdown hub) (fun () -> f clock hub)

(* The same sequence through the hub and on a state of its own. *)
let events_as_state_machine () =
  with_hub @@ fun _ hub ->
  let inc = Event_state.Incarnation.make ~name:"a1" ~nonce:"n" in
  let direct = Event_state.create () in
  let seq =
    [ event ~id:"e1" "working"; event ~id:"e1" "working"; event ~id:"e2" "done";
      event "working" ]
  in
  List.iter
    (fun ev ->
      let via =
        Front_state.call hub
          (Front_state.Record { incarnation = inc; event = ev; pi_process = None })
      in
      let expected =
        if Event_state.duplicate direct inc ev.Hook_event.id then Front_state.Duplicate
        else
          let previous = Event_state.current_type direct inc in
          if Event_state.apply direct inc ev ~pi_process:None then
            Front_state.Applied { previous }
          else Front_state.Stale
      in
      Alcotest.(check bool) "same outcome" true (via = expected))
    seq;
  Alcotest.(check string) "same report"
    (Yojson.Safe.to_string (Event_state.report direct))
    (Yojson.Safe.to_string (Front_state.call hub Front_state.Event_report))

let token_bucket () =
  with_hub @@ fun _ hub ->
  let inc = Event_state.Incarnation.make ~name:"a1" ~nonce:"n" in
  let taken =
    List.init 40 (fun _ -> Front_state.call hub (Front_state.Take_token inc))
  in
  Alcotest.(check int) "30 tokens at once" Event_state.bucket_capacity
    (List.length (List.filter Fun.id taken))

let signals () =
  with_hub @@ fun _ hub ->
  let envelope name =
    `Assoc
      [
        ("v", `Int 0);
        ("type", `String "board.updated");
        ("source", `String name);
        ( "object",
          `Assoc [ ("kind", `String "board"); ("id", `String name); ("version", `Int 3) ] );
        ("at", `Int 7);
      ]
  in
  Alcotest.(check bool) "published" true
    (Front_state.call hub (Front_state.Publish_signal (envelope "b1", 5.)));
  Alcotest.(check bool) "invalid refused" false
    (Front_state.call hub (Front_state.Publish_signal (`Assoc [], 5.)));
  Alcotest.(check int) "one" 1 (List.length (Front_state.call hub Front_state.Signals));
  Front_state.call hub (Front_state.Discard_board_signal "b1");
  Alcotest.(check int) "none" 0 (List.length (Front_state.call hub Front_state.Signals))

let board_updated_and_documents () =
  with_hub @@ fun _ hub ->
  let envelope name version =
    `Assoc
      [
        ("v", `Int 0);
        ("type", `String "board.updated");
        ("source", `String name);
        ( "object",
          `Assoc [ ("kind", `String "board"); ("id", `String name); ("version", `Int version) ] );
        ("at", `Float 7.5);
      ]
  in
  let update ?(refresh = false) name version =
    Front_state.call hub
      (Front_state.Board_updated
         { envelope = envelope name version; identity = 5.; name; refresh })
  in
  let targets session = Front_state.call hub (Front_state.Open_targets session) in
  let snapshot () = Front_state.call hub (Front_state.Open_snapshot None) in
  Alcotest.(check bool) "an owner's write" true (update "b1" 1);
  Alcotest.(check int) "a signal, no refresh" 1
    (List.length (Front_state.call hub Front_state.Signals));
  Alcotest.(check int) "nothing queued" 0 (List.length (snapshot ()));
  Alcotest.(check bool) "an agent's write" true (update ~refresh:true "b1" 2);
  Alcotest.(check int) "the signal is replaced, not added" 1
    (List.length (Front_state.call hub Front_state.Signals));
  Alcotest.(check int) "a refresh queued" 1 (List.length (snapshot ()));
  let identity projection = Yojson.Safe.Util.member "identity" (List.hd projection) in
  Alcotest.(check bool) "control refresh names the queued incarnation" true
    (identity (Front_state.call hub Front_state.Control_opens) = `Float 5.);
  Alcotest.(check bool) "legacy refresh keeps its field set" true
    (identity (snapshot ()) = `Null);
  Alcotest.(check bool) "an invalid envelope" false
    (Front_state.call hub
       (Front_state.Board_updated
          { envelope = `Assoc []; identity = 5.; name = "b1"; refresh = true }));
  Alcotest.(check int) "queues nothing" 1 (List.length (snapshot ()));
  let document session target =
    Front_state.call hub
      (Front_state.Open_document
         (fun seq ->
           `Assoc
             [
               ("kind", `String "file");
               ("target", `String target);
               ("seq", `Int seq);
               ("session", match session with Some s -> `String s | None -> `Null);
             ]))
  in
  document (Some "b1") "/a.md";
  document None "/b.md";
  document (Some "b1") "/c.md";
  Alcotest.(check (list string)) "the session's own documents, in order"
    [ "/a.md"; "/c.md" ] (targets "b1");
  Alcotest.(check (list string)) "a command has no target" [] (targets "none");
  for i = 1 to 25 do
    document (Some "x") (Printf.sprintf "/n%d" i)
  done;
  Alcotest.(check int) "the queue is bounded" Open_queue.keep (List.length (snapshot ()))

let skeleton_answer () =
  with_hub @@ fun _ hub ->
  let text =
    Front_state.call hub (Front_state.Answer { since = None; client_version = "cv" })
  in
  match Yojson.Safe.from_string text with
  | `Assoc fields ->
      Alcotest.(check bool) "no row" true (List.assoc "mesh" fields = `List []);
      Alcotest.(check bool) "full" true (List.assoc "full" fields = `Bool true);
      Alcotest.(check bool) "instance from the random bytes" true
        (List.assoc "instance" fields = `String "0101010101010101")
  | _ -> Alcotest.fail "not an object"

module Producer = struct
  let rounds = ref 0

  let membership raw =
    { Front_state.build = (fun _new -> ( List.map
        (fun s ->
          match s with
          | `Assoc f -> `Assoc (f @ [ ("rank", `Null); ("ready", `Bool false) ])
          | v -> v)
        raw,
      [] )) }

  let round (r : Front_state.host_read) =
    incr rounds;
    {
      Front_state.rows =
        List.map
          (function
            | `Assoc f -> `Assoc (f @ [ ("rank", `Null); ("label", `String "x") ])
            | v -> v)
          r.raw;
      top = [ ("external", `List []); ("folders", `List []) ];
      listed = r.listed;
    }

  let unconfirmed () = [ ("a1", 5.) ]

  let extras () =
    { Front_state.update = Some `Null; session_requests = None; agent_mail_consent = None;
      forge_watch_requests = None; forge_watch = None }
end

let round_publishes () =
  with_hub ~producer:(module Producer) @@ fun clock hub ->
  let finished = ref false in
  let waiter () =
    Front_state.wait hub ~seconds:2. ~wait_complete:true;
    finished := true
  in
  Eio.Fiber.both waiter (fun () ->
      let steps = ref 0 in
      while (not !finished) && !steps < 1000 do
        incr steps;
        (try Eio_mock.Clock.advance clock with Invalid_argument _ -> ());
        Eio.Fiber.yield ()
      done);
  let text =
    Front_state.call hub (Front_state.Answer { since = None; client_version = "cv" })
  in
  match Yojson.Safe.from_string text with
  | `Assoc fields -> (
      Alcotest.(check bool) "a round ran" true (!Producer.rounds >= 1);
      match List.assoc "mesh" fields with
      | `List [ `Assoc row ] ->
          Alcotest.(check bool) "ready" true (List.assoc "ready" row = `Bool true);
          Alcotest.(check bool) "wake unconfirmed" true
            (List.assoc "wake_unconfirmed" row = `Bool true)
      | _ -> Alcotest.fail "one row")
  | _ -> Alcotest.fail "not an object"

module Failing_extras = struct
  include Producer

  let extras () = failwith "extras"
end

(* An extras read that raises is logged and never stops a round. *)
let failing_extras () =
  Eio_mock.Backend.run @@ fun () ->
  let clock = Eio_mock.Clock.make () in
  let logged = ref [] in
  Eio.Switch.run @@ fun sw ->
  let hub =
    Front_state.create
      (effects ~log:(fun l -> logged := l :: !logged)
         ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t) ())
  in
  Front_state.start ~sw ~producer:(module Failing_extras) hub;
  let finished = ref false in
  Eio.Fiber.both
    (fun () ->
      Front_state.wait hub ~seconds:2. ~wait_complete:true;
      finished := true)
    (fun () ->
      let steps = ref 0 in
      while (not !finished) && !steps < 1000 do
        incr steps;
        (try Eio_mock.Clock.advance clock with Invalid_argument _ -> ());
        Eio.Fiber.yield ()
      done);
  Alcotest.(check bool) "published" true (Front_state.call hub Front_state.Has_top);
  Alcotest.(check bool) "logged" true
    (List.exists (fun l -> String.length l > 16 && String.sub l 0 16 = "sessions: extras") !logged);
  Front_state.shutdown hub

(* A producer can finish synchronously after a stop request, before the stop
   waiter is scheduled. Its final publication must not escape the daemon. *)
let producer_finishes_at_shutdown ~from_extras () =
  Eio_mock.Backend.run @@ fun () ->
  let clock = Eio_mock.Clock.make () in
  Eio.Switch.run @@ fun sw ->
  let hub = Front_state.create
      (effects ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t) ()) in
  let finished, resolve_finished = Eio.Promise.create () in
  let module Stopping_producer = struct
    include Producer
    let stop () =
      Front_state.shutdown hub;
      Eio.Promise.resolve resolve_finished ()
    let round r =
      if not from_extras then stop ();
      Producer.round r
    let extras () =
      if from_extras then stop ();
      Producer.extras ()
  end in
  Front_state.start ~sw ~producer:(module Stopping_producer) hub;
  Front_state.call hub Front_state.Want_round;
  Eio.Promise.await finished;
  for _ = 1 to 5 do Eio.Fiber.yield () done

let after_shutdown () =
  Eio_mock.Backend.run @@ fun () ->
  let clock = Eio_mock.Clock.make () in
  let hub = Front_state.create (effects ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t) ()) in
  Alcotest.check_raises "before start" Front_state.Shut_down (fun () ->
      ignore (Front_state.call hub Front_state.Has_top));
  Eio.Switch.run @@ fun sw ->
  Front_state.start ~sw hub;
  ignore (Front_state.call hub Front_state.Has_top);
  Front_state.shutdown hub;
  Front_state.shutdown hub;
  Alcotest.check_raises "after shutdown" Front_state.Shut_down (fun () ->
      ignore (Front_state.call hub Front_state.Has_top))

let () =
  Alcotest.run "front_state"
    [
      ( "owner",
        [
          Alcotest.test_case "events as the state machine" `Quick events_as_state_machine;
          Alcotest.test_case "token bucket" `Quick token_bucket;
          Alcotest.test_case "signals" `Quick signals;
          Alcotest.test_case "board updates and opened documents" `Quick
            board_updated_and_documents;
          Alcotest.test_case "skeleton answer" `Quick skeleton_answer;
        ] );
      ( "lifecycle",
        [
          Alcotest.test_case "a round publishes" `Quick round_publishes;
          Alcotest.test_case "failing extras" `Quick failing_extras;
          Alcotest.test_case "round finishes at shutdown" `Quick
            (producer_finishes_at_shutdown ~from_extras:false);
          Alcotest.test_case "extras finish at shutdown" `Quick
            (producer_finishes_at_shutdown ~from_extras:true);
          Alcotest.test_case "after shutdown" `Quick after_shutdown;
        ] );
    ]
