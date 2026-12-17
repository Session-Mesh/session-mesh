(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the hub's event route and
   the agent mail wakes (Mail_wake, Mail_routes) native, for the tests that
   run it on its own (tests/web-front-wake.test.ts, among others). mesh-web
   binds them too, with the native listing. *)

(* Test the status on the actual native routes when a mailbox operation
   throws after the request passes the route's checks. No dispatcher is
   needed when all mailbox operations fail at their blocking boundary. *)
let failing_mail ~sw:_ ~env ~(config : Front_env.t) =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  let pty = Term_session.unix_pty ~net config.pty_socket in
  let host body = Host_request.request pty ~clock body in
  let hub =
    Front_state.create
      (Front_state_effects.real ~net ~clock ~pty_socket:config.pty_socket)
  in
  let mail =
    Mesh_agent_mail.create
      {
        file = Filename.concat config.conf_dir "agent-mail.json";
        now = (fun () -> 1.);
        token = Mesh_agent_mail.default_token;
        offers = (fun () -> None);
      }
  in
  let wake =
    Mail_wake.create
      {
        environment = { home = Mesh_pycompat.expanduser ~environ:Sys.getenv_opt "~"; cache_dir = None; getenv = Sys.getenv_opt };
        hub;
        mail;
        host;
        blocking =
          (fun _ -> invalid_arg "simulated internal mail invariant failure");
        mono = (fun () -> 0.);
        within = (fun _ _ -> false);
        log = ignore;
        claude =
          Claude_poster.create
            {
              directory = config.conf_dir;
              confirm_seconds = 20.;
              clock = (fun () -> 1.);
              send = (fun ~path:_ _ -> false);
            };
        codex =
          Codex_wake.create
            {
              conf_dir = config.conf_dir;
              getenv = (fun _ -> None);
              host_list = (fun () -> None);
              blocking = (fun f -> f ());
              account_home = (fun _ -> Ok None);
              log = ignore;
            };
      }
  in
  Mail_routes.routes { wake; host; flow_record = ignore }

let () =
  match Sys.getenv_opt "MESH_TEST_MAIL_THROW" with
  | Some "1" ->
      Front_main.run ~extra_native:failing_mail ~native_events:false ()
  | _ -> Front_main.run ~native_wake:true ~native_events:true ()
