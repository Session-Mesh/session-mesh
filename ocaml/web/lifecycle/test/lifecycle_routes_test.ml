(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The lifecycle routes the front binds: exactly these, each native in the
   dispatch table beside G1 without a conflict. Nothing is read or sent: the
   handlers are not run (tests/web-front-lifecycle.test.ts runs
   them against server.py's recorded answers). *)


let routes () =
  Eio_main.run @@ fun env ->
  let lifecycle =
    Front_lifecycle.create ~clock:(Eio.Stdenv.clock env)
      ~pty:(Pty_client.unix ~net:(Eio.Stdenv.net env) "/nonexistent/ptyhost.sock")
      ~conf_dir:(Lifecycle_stores.conf_dir "/nonexistent")
  in
  let natives = Lifecycle_routes.routes lifecycle in
  let ids = List.map Route_handler.id natives in
  Alcotest.(check (list string)) "the lifecycle routes" [ "POST /api/organize"; "GET /api/restore/rebind" ] ids;
  match Front_auth.dispositions ~native:natives with
  | Error e -> Alcotest.fail e
  | Ok d -> List.iter (fun id -> Alcotest.(check bool) (id ^ " native") true (List.assoc id d = Front_auth.Native_route)) ids

(* the session-action routes: exactly claim and the operator's switch status, beside the lifecycle ones *)
let session_actions () =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let dir = Filename.temp_dir "session-actions-" "" in
  Unix.chmod dir 0o700;
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store = Session_action_routes.open_store conf_dir in
  let actions =
    Front_session_actions.create ~sw ~clock:(Eio.Stdenv.clock env)
      ~pty:(Pty_client.unix ~net:(Eio.Stdenv.net env) "/nonexistent/ptyhost.sock")
      ~conf_dir ~store
      ~pending:(fun h ->
        let module H = (val h : G7b_host.HOST) in
        (module Front_session_actions.Unwired (H) : Front_session_actions.PENDING))
  in
  let lifecycle =
    Front_lifecycle.create ~clock:(Eio.Stdenv.clock env)
      ~pty:(Pty_client.unix ~net:(Eio.Stdenv.net env) "/nonexistent/ptyhost.sock")
      ~conf_dir
  in
  let natives = Session_action_routes.routes ~trust_proxy:false actions in
  let ids = List.map Route_handler.id natives in
  Alcotest.(check (list string))
    "the session-action routes"
    [ "POST /api/session-actions/{request_id}/claim"; "GET /api/session-actions/operator/switch/{request_id}" ]
    ids;
  (match Front_auth.dispositions ~native:(Lifecycle_routes.routes lifecycle @ natives) with
  | Error e -> Alcotest.fail e
  | Ok d ->
      List.iter (fun id -> Alcotest.(check bool) (id ^ " native") true (List.assoc id d = Front_auth.Native_route)) ids;
      List.iter
        (fun id -> Alcotest.(check bool) (id ^ " forwarded") true (List.assoc id d <> Front_auth.Native_route))
        [
          "GET /api/session-actions/@self/request"; "POST /api/session-actions/@self/request";
          "POST /api/session-actions/operator/switch"; "GET /api/session-actions/@self/accounts";
          "POST /api/session-actions/{request_id}/recover-fence"; "POST /api/session-actions/{request_id}/decision";
        ]);
  Session_request_db.close store;
  Array.iter (fun n -> Sys.remove (Filename.concat dir n)) (Sys.readdir dir);
  Unix.rmdir dir

let () =
  Alcotest.run "lifecycle_routes"
    [
      ("routes", [ Alcotest.test_case "bound" `Quick routes ]);
      ("session actions", [ Alcotest.test_case "bound" `Quick session_actions ]);
    ]
