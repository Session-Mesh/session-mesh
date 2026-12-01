(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-attach: use a mesh terminal from any local terminal (see Attach_cli). *)

open Mesh_session_cli

let getenv name =
  match Sys.getenv_opt name with
  (* pathlib expands a present but empty HOME to the root directory. *)
  | Some "" when name = "HOME" -> Some "/"
  | value -> value

let die message =
  prerr_endline message;
  exit 1

let terminal_size () =
  match Terminal.size Unix.stdout with Some size -> size | None -> (40, 120)

let () =
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  (* meshpaths.py is imported first: a bad directory variable ends the run before anything else. *)
  let conf =
    match Mesh_paths.conf_dir getenv with
    | Ok dir -> dir
    | Error message -> die message
  in
  (match Mesh_paths.cache_dir getenv with
  | Ok _ -> ()
  | Error message -> die message);
  let socket = Mesh_platform.client_socket_path () in
  let host =
    match socket with
    | Some socket -> Pty_host.connect_unix ~socket
    | None ->
        {
          Pty_host.request =
            (fun _ -> Error (Pty_host.Unreachable "no socket path"));
        }
  in
  let attach ~name =
    match socket with
    | None -> Attach_cli.Attach_failed (Pty_host.Unreachable "no socket path")
    | Some socket -> (
        let rows, cols = terminal_size () in
        match Attach_session.handshake ~socket ~name ~rows ~cols with
        | Error failure -> Attach_cli.Attach_failed failure
        | Ok fd -> (
            match
              Attach_session.stream fd ~stdin:Unix.stdin ~stdout:Unix.stdout
                ~size:terminal_size
            with
            | Ok outcome -> Attach_cli.Attached outcome
            | Error failure -> Attach_cli.Attach_failed failure))
  in
  let env : Attach_cli.env =
    {
      host;
      getenv = Sys.getenv_opt;
      pid = Unix.getpid ();
      parent =
        (fun pid ->
          match Mesh_platform.process pid with
          | Ok p -> Some p.ppid
          | Error _ -> None);
      hint =
        Attach_text.start_hint_of_platform Mesh_platform.platform
          ~uid:(Unix.getuid ());
      home =
        (match Mesh_paths.home getenv with
        | Ok home -> home
        | Error message -> die message);
      cwd =
        (fun () -> try Sys.getcwd () with Sys_error message -> die message);
      both_terminals =
        (fun () -> Unix.isatty Unix.stdin && Unix.isatty Unix.stdout);
      organize =
        (fun () -> Organize_view.load ~conf_dir:conf ~now:Unix.gettimeofday);
      read_token =
        (fun () -> Py_oserror.read_text (Filename.concat conf "token"));
      fresh_nonce = Session_credentials.fresh_nonce;
      attach;
      out =
        (fun line ->
          print_string line;
          print_char '\n';
          flush stdout);
      err =
        (fun line ->
          prerr_string line;
          prerr_char '\n';
          flush stderr);
    }
  in
  let status = Attach_cli.run env (List.tl (Array.to_list Sys.argv)) in
  if status = 130 then begin
    (* Python dies of the SIGINT it was interrupted by. *)
    Sys.set_signal Sys.sigint Sys.Signal_default;
    Unix.kill (Unix.getpid ()) Sys.sigint
  end;
  exit status
