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

let wake hub host =
  let mail =
    Mesh_agent_mail.create
      {
        Mesh_agent_mail.file = "/nonexistent/agent-mail.json";
        now = (fun () -> 1.);
        token = Mesh_agent_mail.default_token;
        offers = (fun () -> None);
      }
  in
  Mail_wake.create
    {
        environment = { home = "/nonexistent"; cache_dir = None; getenv = (fun _ -> None) };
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
            account_home = (fun _ -> Ok None);
            log = ignore;
          };
    }

let wake_capabilities () =
  Eio_main.run @@ fun _ ->
  Eio.Switch.run @@ fun sw ->
  let hub = hub () in
  Front_state.start ~sw hub;
  let session ?capabilities name created agent nonce =
    let agent_fields =
      if agent = "pi" then
        [ ("agent", `String "shell"); ("known_agent", `String "pi") ]
      else [ ("agent", `String agent) ]
    in
    let fields =
      [
        ("name", `String name);
        ("pid", `Int 4242);
        ("cwd", `String "/tmp");
        ("created", `Float created);
        ("activity", `Float created);
        ("attached", `Int 0);
        ( "meta",
          `Assoc (("nonce", `String (String.make 32 nonce)) :: agent_fields) );
      ]
    in
    `Assoc
      (fields
      @ Option.fold ~none:[]
          ~some:(fun caps -> [ ("pty_capabilities", caps) ])
          capabilities)
  in
  let wake_v1 = `String "agent_wake_v1" in
  let lease_v1 = `String "human_input_lease_v1" in
  let invalid =
    [
      None;
      Some wake_v1;
      Some (`List [ wake_v1 ]);
      Some (`List [ wake_v1; wake_v1; lease_v1 ]);
      Some (`List [ wake_v1; `Int 7; lease_v1 ]);
      Some (`List [ wake_v1; `Assoc []; lease_v1 ]);
    ]
  in
  let valid = `List [ wake_v1; lease_v1; `String "future_extension" ] in
  let check targets expected =
    match Mail_wake.targets targets with
    | None -> Alcotest.fail "wake targets not available"
    | Some rows ->
        let open Yojson.Safe.Util in
        let actual =
          List.map
            (fun row ->
              ( row |> member "id" |> to_string,
                row |> member "wake_capable" |> to_bool ))
            rows
        in
        Alcotest.(check (list (pair string bool)))
          "wake capabilities by identity" expected actual
  in
  List.iter
    (fun capabilities ->
      let listed =
        `List
          [
            session ?capabilities "alpha" 1. "claude" 'a';
            session ?capabilities "beta" 2. "claude" 'b';
          ]
      in
      check
        (wake hub (fun _ -> Host_request.Reply listed))
        [ ("alpha", false); ("beta", false) ])
    invalid;
  let pi = ref (session ~capabilities:valid "pi" 3. "pi" 'c') in
  let targets =
    wake hub (fun _ ->
        Host_request.Reply
          (`List
             [
               session "alpha" 1. "claude" 'a';
               session ~capabilities:valid "beta" 2. "claude" 'b';
               !pi;
             ]))
  in
  check targets [ ("alpha", false); ("beta", true); ("pi", false) ];
  let pi_identity =
    match
      Mesh_mail_ids.Identity.of_json
        (`Assoc
           [
             ("id", `String "pi");
             ("created", `Float 3.);
             ("agent", `String "pi");
           ])
    with
    | Some identity -> identity
    | None -> Alcotest.fail "invalid Pi test identity"
  in
  (match Mail_wake.pi_stream targets pi_identity ~keep_alive:true with
  | Ok _ -> ()
  | Error _ -> Alcotest.fail "Pi could not register its wake stream");
  check targets [ ("alpha", false); ("beta", true); ("pi", true) ];
  pi := session ~capabilities:valid "pi" 4. "pi" 'd';
  check targets [ ("alpha", false); ("beta", true); ("pi", false) ];
  Mail_wake.shutdown targets

let routes () =
  let hub = hub () in
  let host _ = Host_request.Unreachable in
  let wake = wake hub host in
  let mail_routes =
    Mail_routes.routes { Mail_routes.wake; host; flow_record = ignore }
  in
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
          Alcotest.(check bool)
            (id ^ " native") true
            (List.assoc id d = Front_auth.Native_route))
        (ids all)

let () =
  Alcotest.run "cluster_routes"
    [
      ("routes", [ Alcotest.test_case "bound natively" `Quick routes ]);
      ( "mail",
        [
          Alcotest.test_case "wake capabilities follow live identities" `Quick
            wake_capabilities;
        ] );
    ]
