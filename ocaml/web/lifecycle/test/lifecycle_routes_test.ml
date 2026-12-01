(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The lifecycle routes the front binds: exactly these, each native in the
   dispatch table beside G1 without a conflict. Nothing is read or sent: the
   handlers are not run (tests/web-front-lifecycle-differential.test.ts runs
   them against server.py). *)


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

let () = Alcotest.run "lifecycle_routes" [ ("routes", [ Alcotest.test_case "bound" `Quick routes ]) ]
