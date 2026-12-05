(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh_demo_maintain_main: local operator maintenance of the stored demo archives.
   See Demo_maintain. Built by dune and not installed: run it from the checkout
   with [dune exec ./bin/mesh_demo_maintain_main.exe -- list] in ocaml/. *)

open Mesh_session_cli

let die message =
  prerr_endline ("mesh_demo_maintain_main: " ^ message);
  exit 1

let sessions () =
  match Mesh_platform.client_socket_path () with
  | None -> None
  | Some socket -> (
      let host = Pty_host.connect_unix ~socket in
      match host.Pty_host.request (`Assoc [ ("op", `String "list") ]) with
      | Ok (`List rows) -> Some rows
      | Ok _ | Error _ -> None)

let () =
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  let conf_dir = match Mesh_paths.conf_dir Sys.getenv_opt with Ok dir -> dir | Error message -> die message in
  let env =
    {
      Demo_maintain.conf_dir;
      sessions;
      out = (fun text -> print_string text; flush stdout);
      err = prerr_endline;
    }
  in
  let args = match Array.to_list Sys.argv with [] -> [] | _ :: args -> args in
  exit (Demo_maintain.run env args)
