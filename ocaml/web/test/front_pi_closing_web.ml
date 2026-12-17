(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A close command on stdin shuts down the wake streams while the native
   HTTP listener continues accepting requests. *)
let mail_routes ~sw ~env ~(config : Front_env.t) =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  let pty = Term_session.unix_pty ~net config.pty_socket in
  let host body = Host_request.request pty ~clock body in
  let effects =
    Front_state_effects.real ~net ~clock ~pty_socket:config.pty_socket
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
        hub = Front_state.create effects;
        mail;
        host;
        blocking = (fun f -> f ());
        mono = effects.mono;
        within =
          (fun seconds f ->
            Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) = Ok ());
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
  Eio.Fiber.fork_daemon ~sw (fun () ->
      let input = Eio.Buf_read.of_flow ~max_size:16 (Eio.Stdenv.stdin env) in
      (match Eio.Buf_read.line input with
      | "close" -> Mail_wake.shutdown wake
      | exception End_of_file -> ()
      | _ -> invalid_arg "expected the close command");
      `Stop_daemon);
  Mail_routes.routes { wake; host; flow_record = ignore }

let () = Front_main.run ~extra_native:mail_routes ~native_events:false ()
