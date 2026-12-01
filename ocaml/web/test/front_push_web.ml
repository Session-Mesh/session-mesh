(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the push routes answered
   on a push owner (Push_owner, Push_routes) with the HTTPS client
   (Push_https), for tests/web-front-push-differential.test.ts and
   tests/web-front-push-watcher-differential.test.ts. mesh-web itself keeps
   them forwarded while server.py's notifier writes push.json.

   The notifier (Push_watcher) needs a listing, which the front cannot produce
   yet: this test double reads it from the file MESH_TEST_PUSH_LISTING names
   (the test writes server.py's GET /api/sessions there); without that
   variable no notifier runs. *)

let listing path () =
  match Yojson.Safe.from_file path with
  | data -> Some data
  | exception (Sys_error _ | Yojson.Json_error _) -> None

let () =
  Front_main.run ~native_push:true
    ?push_listing:(Option.map listing (Sys.getenv_opt "MESH_TEST_PUSH_LISTING"))
    ~native_events:false ()
