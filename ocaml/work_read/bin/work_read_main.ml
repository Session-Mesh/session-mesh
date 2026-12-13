(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type mode = Read | Write | Mcp | Logout | Transcripts | Rename | Attach | History

let mode_of_name = function
  | "work-read" | "work_read_main.exe" | "work-read-linux-x86_64" | "work-read-linux-aarch64"
  | "work-read-macos-arm64" -> Some Read
  | "work-write" | "work_write_main.exe" | "work-write-linux-x86_64" | "work-write-linux-aarch64"
  | "work-write-macos-arm64" -> Some Write
  | "work-mcp" | "work_mcp_main.exe" | "work-mcp-linux-x86_64" | "work-mcp-linux-aarch64"
  | "work-mcp-macos-arm64" -> Some Mcp
  | "mesh-logout-all" | "mesh_logout_all_main.exe" | "mesh-logout-all-linux-x86_64"
  | "mesh-logout-all-linux-aarch64" | "mesh-logout-all-macos-arm64" -> Some Logout
  | "mesh-read" | "mesh_read_main.exe" | "mesh-read-linux-x86_64"
  | "mesh-read-linux-aarch64" | "mesh-read-macos-arm64" -> Some Transcripts
  | "mesh-rename" | "mesh_rename_main.exe" | "mesh-rename-linux-x86_64"
  | "mesh-rename-linux-aarch64" | "mesh-rename-macos-arm64" -> Some Rename
  | "mesh-attach" | "mesh_attach_main.exe" | "mesh-attach-linux-x86_64"
  | "mesh-attach-linux-aarch64" | "mesh-attach-macos-arm64" -> Some Attach
  | "mesh-history" | "mesh_history_main.exe" | "mesh-history-linux-x86_64"
  | "mesh-history-linux-aarch64" | "mesh-history-macos-arm64" -> Some History
  | _ -> None

let run_transcripts () =
  match Mesh_read.Config.from_env () with
  | Error message ->
      prerr_endline ("mesh-read: " ^ message);
      78
  | Ok config ->
      Mcp_kit_stdio.run_channels (Mesh_read.server config) stdin stdout;
      0

let run_mcp () =
  Work_mcp.Work_identity.scrub_environment ();
  let server = Work_mcp.Work_server.server () in
  let server =
    match Sys.getenv_opt "MESH_MCP_TRACE_JOURNAL" with
    | Some path when path <> "" && not (Filename.is_relative path) ->
        Mcp_kit.Server.with_observer server (Mesh_trace_journal.observer_anonymous ())
    | _ -> server
  in
  Work_mcp.Work_stdio.run server stdin stdout;
  0

exception Write_failed of string * string

(* A line that cannot be written (a closed or broken pipe, a full disk) stops
   the command at once: exit 1, never an uncaught exception. *)
let line name channel text =
  try
    output_string channel text;
    output_char channel '\n';
    flush channel
  with Sys_error message -> raise (Write_failed (name, message))

(* Said on stderr when it is stdout that failed; stderr may be gone too. *)
let report_failed_write name message =
  if name = "stdout" then
    try
      prerr_endline
        (Printf.sprintf "mesh-logout-all: cannot write on %s (%s)" name message)
    with Sys_error _ -> ()

let run_logout args =
  (* A mesh that closes the connection while the request is written is a mesh
     that does not answer (EPIPE), not a reason to die. *)
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  let output =
    { Mesh_logout_all.out = line "stdout" stdout; err = line "stderr" stderr }
  in
  match Mesh_logout_all.run ~getenv:Sys.getenv_opt ~args output with
  | code -> code
  | exception Write_failed (name, message) ->
      report_failed_write name message;
      (* Not [exit]: its flush of the line left in the channel would fail
         again, uncaught. *)
      Unix._exit 1

let main name args =
  (* A known alias keeps its parser; explicit selection is for renamed images. *)
  let selected =
    match mode_of_name name with
    | Some mode -> Some (mode, args)
    | None -> (
        match args with
        | "work-read" :: rest -> Some (Read, rest)
        | "work-write" :: rest -> Some (Write, rest)
        | "work-mcp" :: rest -> Some (Mcp, rest)
        | "mesh-logout-all" :: rest -> Some (Logout, rest)
        | "mesh-read" :: rest -> Some (Transcripts, rest)
        | "mesh-rename" :: rest -> Some (Rename, rest)
        | "mesh-attach" :: rest -> Some (Attach, rest)
        | "mesh-history" :: rest -> Some (History, rest)
        | _ -> None)
  in
  match selected with
  | Some (Read, args) -> Work_read.Wr_cmd.main args
  | Some (Write, args) -> Work_write.Ww_cmd.main args
  | Some (Mcp, _) -> run_mcp ()
  | Some (Logout, args) -> run_logout args
  | Some (Transcripts, _) -> run_transcripts ()
  | Some (Rename, args) -> Mesh_session_cli.Rename_native.run args
  | Some (Attach, args) -> Mesh_session_cli.Attach_native.run args
  | Some (History, args) ->
      Mesh_runner_commands.History_native.run args;
      0
  | None ->
      prerr_endline "usage: renamed work helper requires work-read, work-write, work-mcp, mesh-logout-all, mesh-read, mesh-rename, mesh-attach or mesh-history as its first argument";
      2

let () = exit (main (Filename.basename Sys.argv.(0)) (List.tl (Array.to_list Sys.argv)))
