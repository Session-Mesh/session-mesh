(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-rename: rename a mesh session or file it in a folder (see Rename_cli). *)

open Mesh_session_cli

let getenv name =
  match Sys.getenv_opt name with
  (* pathlib expands a present but empty HOME to the root directory. *)
  | Some "" when name = "HOME" -> Some "/"
  | value -> value

let die message =
  prerr_endline message;
  exit 1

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
  let host =
    match Mesh_platform.client_socket_path () with
    | Some socket -> Pty_host.connect_unix ~socket
    | None ->
        {
          Pty_host.request =
            (fun _ -> Error (Pty_host.Unreachable "no socket path"));
        }
  in
  let port () = Mesh_paths.port getenv in
  let env : Rename_cli.env =
    {
      host;
      getenv = Sys.getenv_opt;
      pid = Unix.getpid ();
      parent =
        (fun pid ->
          match Mesh_platform.process pid with
          | Ok p -> Some p.ppid
          | Error _ -> None);
      read_token =
        (fun () -> Py_oserror.read_text (Filename.concat conf "token"));
      post =
        (fun ~token ~body ->
          match (port (), Mesh_local_http.bearer token) with
          | Ok port, Ok auth ->
              Mesh_local_http.post ~timeout:10. ~json_body:body ~port
                ~route:"/api/organize" auth ()
          | Error message, _ | _, Error message ->
              Mesh_local_http.Failed message);
      port_error =
        (fun () ->
          match port () with Ok _ -> None | Error message -> Some message);
      out =
        (fun line ->
          print_string line;
          print_char '\n';
          flush stdout);
      err =
        (fun text ->
          prerr_string text;
          flush stderr);
    }
  in
  exit (Rename_cli.run env (List.tl (Array.to_list Sys.argv)))
