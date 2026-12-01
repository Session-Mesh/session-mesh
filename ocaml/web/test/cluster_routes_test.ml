(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The routes of the wake owner, the push owner and the open queue: exactly
   the ones listed, each bound natively beside the hub's event route and the
   G4 read routes without a conflict. mesh-web binds none of them
   (native_routes_test pins its native set). *)

let hub () =
  Front_state.create
    {
      Front_state.wall = (fun () -> 1.);
      mono = (fun () -> 0.);
      sleep = (fun _ -> ());
      random_bytes = (fun n -> String.make n 'x');
      host = (fun _ -> Front_state.Unreachable);
      pty = (fun _ -> Error (Pty_error.Transport Pty_error.Not_sent));
      read_host =
        (fun () ->
          { Front_state.raw = []; listed = false; identity = None; order = 0. });
      pi_foreground = (fun ~leader:_ ~reported:_ -> None);
      claim_conversation = (fun _ -> ());
      wake_trigger = (fun () -> ());
      log = ignore;
      https = Front_state.Https.stub;
    }

let ids natives = List.map Route_handler.id natives

let routes () =
  let hub = hub () in
  let mail =
    Mesh_agent_mail.create
      {
        Mesh_agent_mail.file = "/nonexistent/agent-mail.json";
        now = (fun () -> 1.);
        token = Mesh_agent_mail.default_token;
        offers = (fun () -> None);
      }
  in
  let host _ = Host_request.Unreachable in
  let wake =
    Mail_wake.create
      {
        Mail_wake.hub;
        mail;
        host;
        blocking = (fun f -> f ());
        mono = (fun () -> 0.);
        within = (fun _ _ -> false);
        log = ignore;
        claude =
          Claude_poster.create
            {
              Claude_poster.directory = "/nonexistent/claude-wake";
              confirm_seconds = 20.;
              clock = (fun () -> 1.);
              send = (fun ~path:_ _ -> false);
            };
        codex =
          Codex_wake.create
            {
              Codex_wake.conf_dir = "/nonexistent";
              getenv = (fun _ -> None);
              host_list = (fun () -> None);
              blocking = (fun f -> f ());
              log = ignore;
            };
      }
  in
  let mail_routes = Mail_routes.routes { Mail_routes.wake; host; flow_record = ignore } in
  Alcotest.(check (list string))
    "the wake owner's routes"
    [
      "GET /api/agent-mail/@self/pi-wakes";
      "POST /api/agent-mail/@self/pi-wake-ack";
      "GET /api/agent-mail/@self/inbox";
      "POST /api/agent-mail/@self/read";
      "POST /api/agent-mail/@self/send";
      "POST /api/agent-mail/@self/reply";
      "POST /api/agent-mail/@self/ack";
      "GET /api/agent-mail/overview";
      "POST /api/agent-mail/consent/{request_id}/decision";
      "POST /api/agent-mail/consent/revoke";
    ]
    (ids mail_routes);
  let push =
    Push_routes.routes
      (Push_owner.create
         {
           Push_owner.conf_dir = "/nonexistent";
           getenv = (fun _ -> None);
           post = (fun ~url:_ ~headers:_ ~body:_ -> 0);
           random = (fun n -> String.make n 'x');
           now = (fun () -> 1.);
           log = ignore;
         })
  in
  Alcotest.(check (list string))
    "the push owner's routes"
    [
      "GET /api/push/key";
      "POST /api/push/subscribe";
      "POST /api/push/unsubscribe";
      "POST /api/push/detail";
      "POST /api/push/act";
    ]
    (ids push);
  let opens = Open_routes.routes hub in
  Alcotest.(check (list string))
    "the open queue's routes"
    [
      "POST /api/board/@self/open";
      "POST /api/board/@self/refresh";
      "POST /api/demo-scene/@self/open";
    ]
    (ids opens);
  let all = State_routes.event_routes hub @ mail_routes @ push @ opens in
  match Front_auth.dispositions ~native:all with
  | Error e -> Alcotest.fail e
  | Ok d ->
      List.iter
        (fun id ->
          Alcotest.(check bool) (id ^ " native") true
            (List.assoc id d = Front_auth.Native_route))
        (ids all)

let () =
  Alcotest.run "cluster_routes"
    [ ("routes", [ Alcotest.test_case "bound natively" `Quick routes ]) ]
