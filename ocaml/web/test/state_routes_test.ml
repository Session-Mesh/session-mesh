(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The hub's routes: exactly the session list and the event route, bindable
   beside G1 without a conflict; and the setting of MESH_SESSIONS_WAIT. *)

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
  let state =
    State_routes.routes (hub ()) ~client_version:(fun () -> "")
      ~sessions_wait:2. ~wait_complete:false
  in
  Alcotest.(check (list string))
    "the hub's routes"
    [ "GET /api/sessions"; "POST /api/event" ]
    (ids state);
  Alcotest.(check (list string))
    "the event route alone" [ "POST /api/event" ]
    (ids (State_routes.event_routes (hub ())));
  match Front_auth.dispositions ~native:state with
  | Error e -> Alcotest.fail e
  | Ok d ->
      List.iter
        (fun id ->
          Alcotest.(check bool) (id ^ " native") true
            (List.assoc id d = Front_auth.Native_route))
        (ids state)

let wait_setting () =
  let check text expected =
    Alcotest.(check (float 0.)) (Option.value ~default:"unset" text) expected
      (State_routes.sessions_wait_setting text)
  in
  check None 2.;
  check (Some "") 2.;
  check (Some "60") 60.;
  check (Some "0") 0.;
  check (Some "1.5") 1.5;
  check (Some "3.") 3.;
  check (Some "1234567") 2.;
  check (Some ".5") 2.;
  check (Some "-1") 2.;
  check (Some "1e3") 2.

let () =
  Alcotest.run "state_routes"
    [
      ( "routes",
        [
          Alcotest.test_case "the hub's routes" `Quick routes;
          Alcotest.test_case "MESH_SESSIONS_WAIT" `Quick wait_setting;
        ] );
    ]
