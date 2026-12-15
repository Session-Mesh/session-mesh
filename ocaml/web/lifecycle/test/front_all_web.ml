(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with every optional native
   group of Front_main.run at once (listing, configuration, wake, push,
   sign-in, dictation, lifecycle, History and session actions). The routes on the listing are the
   production composition's (Front_composition.store_owner, the one mesh-web
   runs when its caller opts in): the request store opened first of all, one
   launch owner for POST /api/new, the restore, the rebind, the adopt, the
   History resume and the session actions' execution, the History routes on
   the listing's liveness, the listing's pending session requests on the
   same store, then, just before serving, the approved requests the store
   holds scheduled. The dispatch refuses to start when a route is bound twice or a native handler
   has no route, so starting it checks that the groups share the closed route
   table (tests/web-front-all-groups.test.ts). *)

let test_session_info =
  match Sys.getenv_opt "MESH_TEST_SESSION_INFO_FLAG" with
  | None -> []
  | Some flag ->
      let module Info = Mesh_connector_host.Session_info in
      [ (fun (_ : Session_info_route.session) ->
            let pause = flag ^ ".pause" in
            if Sys.file_exists pause then
              Eio_unix.run_in_systhread (fun () ->
                  Out_channel.with_open_bin (flag ^ ".reading") ignore;
                  let deadline = Unix.gettimeofday () +. 5. in
                  while Sys.file_exists pause && Unix.gettimeofday () < deadline do
                    Unix.sleepf 0.02
                  done;
                  if Sys.file_exists pause then failwith "session info fixture timed out");
            fun (latest : Session_info_route.session) ->
              let name = Mesh_mail_ids.Name.to_string latest.name in
              if not (Sys.file_exists flag) then []
              else
                [ Info.{ label = "Guide <" ^ name ^ ">";
                         url = "https://docs.example.test/guide/" ^ name;
                         tooltip = Some "<img src=broken onerror=alert(1)>";
                         revoke = None; resume = None; automatic = false;
                         account = None; not_watching_yet = false; limit_reached = false; restart_pending = false };
                  Info.{ label = "Reference";
                         url = "https://docs.example.test/reference/" ^ name;
                         tooltip = None; revoke = None; resume = None; automatic = false;
                         account = None; not_watching_yet = false; limit_reached = false; restart_pending = false };
                  Info.{ label = "Invalid";
                         url = "javascript:alert(1)";
                         tooltip = None; revoke = None; resume = None; automatic = false;
                         account = None; not_watching_yet = false; limit_reached = false; restart_pending = false } ]) ]

let () =
  Front_main.run ~extra_native:Lifecycle_routes.extra_native ~native_store_owner:Front_composition.store_owner
    ~session_info_providers:test_session_info
    ~native_listing:true ~native_config:true ~native_wake:true ~native_push:true
    ~native_signin:true ~native_dictation:true ~native_events:true ()
