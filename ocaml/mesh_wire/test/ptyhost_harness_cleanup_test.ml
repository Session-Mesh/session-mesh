(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A real interop client launches the harness, holds its stdin writer, and
   creates a session on the announced socket. The test drives this client
   from a different process so it can also die without running its cleanup. *)

module Fixture = Ptyhost_blackbox

let failf format = Printf.ksprintf failwith format
let require = Fixture.expect
let close fd = try Unix.close fd with Unix.Unix_error (Unix.EBADF, _, _) -> ()
let now () = Int64.to_float (Mtime.to_uint64_ns (Mtime_clock.now ())) /. 1e9

let eventually seconds predicate =
  let deadline = now () +. seconds in
  let rec loop () =
    predicate ()
    || (now () < deadline && (Unix.sleepf 0.02; loop ()))
  in
  loop ()

let read_json fd =
  let deadline = now () +. 10. in
  let byte = Bytes.create 1 and line = Buffer.create 128 in
  let rec read () =
    if Buffer.length line >= 4096 then failwith "oversized fixture report";
    let remaining = deadline -. now () in
    require "fixture report timed out"
      (remaining > 0. && Unix.select [ fd ] [] [] remaining <> ([], [], []));
    if Unix.read fd byte 0 1 = 0 then failwith "fixture report ended early";
    match Bytes.get byte 0 with
    | '\n' -> Yojson.Safe.from_string (Buffer.contents line)
    | ch -> Buffer.add_char line ch; read ()
  in
  read ()

let report out json =
  output_string out (Yojson.Safe.to_string json);
  output_char out '\n';
  flush out

let check_home root report =
  let open Yojson.Safe.Util in
  let home = report |> member "home" |> to_string in
  let socket = report |> member "socket" |> to_string in
  require "harness home is outside the private test root"
    (Filename.dirname home = root
    && String.starts_with ~prefix:"pd-home-" (Filename.basename home));
  let info = Unix.lstat home in
  require "harness home is not a private directory"
    (info.st_kind = Unix.S_DIR && info.st_perm = 0o700
    && info.st_uid = Unix.getuid ());
  require "harness socket is outside the announced home"
    (socket = Filename.concat home "runtime/session-mesh/ptyhost.sock");
  home, socket

let new_session ~socket ~home =
  Eio_main.run (fun env ->
      let module Client =
        Pty_client.Make ((val Pty_client.unix ~net:(Eio.Stdenv.net env) socket))
      in
      let clock = Eio.Stdenv.clock env in
      let open Yojson.Safe.Util in
      let request fields =
        match Client.request_json ~clock (`Assoc fields) with
        | Ok reply -> reply
        | Error error -> failf "PTY request: %s" (Pty_error.transport_name error)
      in
      let name = "owned-cleanup" in
      require "harness host was not fresh" (request [ "op", `String "list" ] = `List []);
      let reply = request [
        "op", `String "new"; "name", `String name; "cwd", `String home;
        (* Keep a real descendant of the shell for the teardown assertion. *)
        "command", `String "/bin/sleep 600 & printf '%s\\n' \"$!\" > cleanup-child.pid; wait";
      ] in
      require "PTY host refused the test session"
        (reply |> member "ok" |> to_bool);
      match request [ "op", `String "list" ] with
      | `List [ row ] ->
          require "PTY host listed the wrong fixture session"
            (row |> member "name" |> to_string = name);
          row |> member "pid" |> to_int
      | _ -> failwith "PTY host did not list one fixture session")

let read_pipe_byte fd =
  let byte = Bytes.create 1 in
  let rec read () =
    match Unix.read fd byte 0 1 with
    | count -> count
    | exception Unix.Unix_error (Unix.EINTR, _, _) -> read ()
  in
  read ()

let client ~harness ~host ~root control reports =
  Sys.set_signal Sys.sigterm Sys.Signal_default;
  ignore (Unix.setsid ());
  Unix.putenv "TMPDIR" root;
  Unix.putenv "MESH_PTYHOST_CMD" host;
  Unix.putenv "SHELL" "/bin/sh";
  let stdin_read, stdin_write = Unix.pipe ~cloexec:true () in
  let stdout_read, stdout_write = Unix.pipe ~cloexec:true () in
  let adapter =
    Unix.create_process harness [| harness; "--interop" |]
      stdin_read stdout_write Unix.stderr
  in
  close stdin_read;
  close stdout_write;
  let reports = Unix.out_channel_of_descr reports in
  report reports (`Int adapter);
  let startup = read_json stdout_read in
  let home, socket = check_home root startup in
  report reports startup;
  report reports (`Int (new_session ~socket ~home));
  (* The writer stays open until the test requests EOF or this process dies. *)
  require "unexpected byte in client lifetime pipe"
    (read_pipe_byte control = 0);
  close stdin_write;
  require "harness did not exit successfully"
    (snd (Unix.waitpid [] adapter) = Unix.WEXITED 0);
  require "harness stdout contained more than its readiness line"
    (read_pipe_byte stdout_read = 0)

let platform = function
  | Ok value -> value
  | Error error -> failwith (Mesh_platform.error_to_string error)

type identity = { process : Mesh_platform.process; uid : int }

let pid identity = identity.process.pid

let live identity =
  match Mesh_platform.process (pid identity) with
  | Ok process ->
      process.incarnation = identity.process.incarnation && process.state <> 'Z'
  | Error Mesh_platform.Not_found -> false
  | Error error -> failwith (Mesh_platform.error_to_string error)

let capture process =
  let uid = platform (Mesh_platform.process_owner process.Mesh_platform.pid) in
  let identity = { process; uid } in
  require "fixture process identity changed" (uid = Unix.getuid () && live identity);
  identity

let signal pid signal =
  try Unix.kill pid signal with Unix.Unix_error (Unix.ESRCH, _, _) -> ()

(* The failure path only signals identities captured before the transition.
   The test's direct child is protected from PID reuse by waitpid. *)
let signal_if_owned identity signal_number =
  if live identity && Mesh_platform.process_owner (pid identity) = Ok identity.uid
  then signal (pid identity) signal_number

let table () = platform (Mesh_platform.snapshot ())

let session_members sid =
  table ()
  |> List.filter (fun (proc : Mesh_platform.process) ->
      proc.sid = sid && proc.state <> 'Z')

let sleep_child ~home ~session_id =
  let marker = Filename.concat home "cleanup-child.pid" in
  let sleep = Unix.realpath "/bin/sleep" in
  let child = ref None in
  let missing f =
    try Some (f ()) with Unix.Unix_error (Unix.ENOENT, _, _) -> None
  in
  let ready () =
    match missing (fun () -> Unix.openfile marker [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0) with
    | None -> false
    | Some fd ->
        let channel = Unix.in_channel_of_descr fd in
        let contents = Fun.protect ~finally:(fun () -> close_in channel)
            (fun () -> In_channel.input_all channel) in
        if not (String.ends_with ~suffix:"\n" contents) then false
        else
          let pid = int_of_string (String.trim contents) in
          match Mesh_platform.process pid with
          | Error Mesh_platform.Not_found -> false
          | Error error -> failwith (Mesh_platform.error_to_string error)
          | Ok proc ->
              require "sleep is not a child of the fixture session"
                (proc.ppid = session_id && proc.sid = session_id);
              require "fixture sleep child exited before the cleanup test" (proc.state <> 'Z');
              match missing (fun () -> Unix.readlink (Printf.sprintf "/proc/%d/exe" pid)) with
              | Some exe when exe = sleep -> child := Some proc; true
              | _ -> false
  in
  require "test session did not start its sleep child" (eventually 5. ready);
  Option.get !child

let fd_flags file =
  let fd = Unix.openfile file [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
  let channel = Unix.in_channel_of_descr fd in
  Fun.protect ~finally:(fun () -> close_in channel) (fun () ->
      In_channel.input_lines channel
      |> List.find_map (fun line ->
          let prefix = "flags:" in
          if not (String.starts_with ~prefix line) then None
          else
            let digits = String.sub line 6 (String.length line - 6) in
            Some (int_of_string ("0o" ^ String.trim digits))))

let lifetime_readers_only adapter process =
  let lifetime = Unix.readlink (Printf.sprintf "/proc/%d/fd/0" adapter) in
  require "harness stdin is not the lifetime pipe"
    (String.starts_with ~prefix:"pipe:[" lifetime);
  let base = Printf.sprintf "/proc/%d" process in
  let fd_dir = Filename.concat base "fd" in
  Array.iter
    (fun fd ->
      try
        if Unix.readlink (Filename.concat fd_dir fd) = lifetime then begin
          match fd_flags (Filename.concat base ("fdinfo/" ^ fd)) with
          | Some flags when flags land 3 = 0 -> ()
          | Some _ -> failwith "host or session retained the lifetime pipe writer"
          | None -> failwith "missing access mode for a lifetime pipe descriptor"
        end
      with Unix.Unix_error (Unix.ENOENT, _, _) -> ())
    (Sys.readdir fd_dir)

type mode = Eof | Parent_term | Parent_kill | Adapter_term | Adapter_int

let mode_name = function
  | Eof -> "eof"
  | Parent_term -> "parent_term"
  | Parent_kill -> "parent_kill"
  | Adapter_term -> "adapter_term"
  | Adapter_int -> "adapter_int"

let run ~harness ~host mode =
  let root = Unix.realpath (Filename.temp_dir ~temp_dir:"/tmp" "phc-" "") in
  let control_read, control_write = Unix.pipe ~cloexec:true () in
  let report_read, report_write = Unix.pipe ~cloexec:true () in
  match Unix.fork () with
  | 0 ->
      close control_write;
      close report_read;
      (try client ~harness ~host ~root control_read report_write; Unix._exit 0
       with error ->
         Printf.eprintf "interop client: %s\n%!" (Printexc.to_string error);
         Unix._exit 1)
  | child ->
      close control_read;
      close report_write;
      let control = ref (Some control_write) in
      let client_process = Fixture.host child in
      let owned = ref [] in
      let finish_client () = Option.iter close !control; control := None in
      let poll_client () = Option.is_some (Fixture.exited client_process) in
      let own process =
        let identity = capture process in
        owned := identity :: !owned;
        identity
      in
      let all_stopped () = List.for_all (fun proc -> not (live proc)) !owned in
      let inspect pid = platform (Mesh_platform.process pid) in
      let read_pid () = Yojson.Safe.Util.to_int (read_json report_read) in
      Fun.protect
        ~finally:(fun () ->
          finish_client ();
          close report_read;
          if not (poll_client ()) then signal child Sys.sigkill;
          ignore (eventually 5. poll_client);
          List.iter (fun proc -> signal_if_owned proc Sys.sigterm) !owned;
          if not (eventually 2. all_stopped) then
            List.iter (fun proc -> signal_if_owned proc Sys.sigkill) !owned;
          if eventually 5. all_stopped then Fixture.remove_tree root)
        (fun () ->
          let adapter_process = inspect (read_pid ()) in
          require "harness is not a child of the fixture client" (adapter_process.ppid = child);
          let adapter = own adapter_process in
          require "fixture client has no separate process group" ((inspect child).pgrp = child);
          let home, _ = check_home root (read_json report_read) in
          let detached = inspect (pid adapter) in
          require "harness was not detached from its client"
            (detached.pgrp = pid adapter && detached.sid = pid adapter);
          let daemon =
            match List.filter (fun (proc : Mesh_platform.process) -> proc.ppid = pid adapter) (table ()) with
            | [ process ] -> own process
            | _ -> failwith "harness did not start exactly one direct daemon"
          in
          require "harness did not launch the configured PTY host"
            (Unix.readlink (Printf.sprintf "/proc/%d/exe" (pid daemon)) = host);
          let session_process = inspect (read_pid ()) in
          require "session is not a child of the fixture PTY host"
            (session_process.ppid = pid daemon && session_process.sid = session_process.pid);
          let session = own session_process in
          let session_id = pid session in
          (* Shell setup can create short-lived helpers before it starts sleep. *)
          let descendant = own (sleep_child ~home ~session_id) in
          List.iter (fun proc -> lifetime_readers_only (pid adapter) (pid proc))
            [ daemon; session; descendant ];
          require "fixture sleep child exited before the cleanup test" (live descendant);
          (match mode with
          | Eof -> finish_client ()
          | Parent_term -> signal (-child) Sys.sigterm
          | Parent_kill -> signal child Sys.sigkill
          | Adapter_term -> signal_if_owned adapter Sys.sigterm
          | Adapter_int -> signal_if_owned adapter Sys.sigint);
          ignore (eventually 8. (fun () ->
            all_stopped () && session_members session_id = []
            && not (Sys.file_exists home)));
          require "harness is still runnable" (not (live adapter));
          require "owned daemon is still runnable" (not (live daemon));
          require "owned session is still runnable" (not (live session));
          require "owned session descendants remain"
            (session_members session_id = [] && not (live descendant));
          require "harness private home remains" (not (Sys.file_exists home));
          (* For adapter signals, holding the client pipe open until cleanup
             distinguishes successful signal handling from a fallback to EOF. *)
          finish_client ();
          require "fixture client remained alive" (eventually 10. poll_client);
          let expected = match mode with
            | Parent_term -> Unix.WSIGNALED Sys.sigterm
            | Parent_kill -> Unix.WSIGNALED Sys.sigkill
            | Eof | Adapter_term | Adapter_int -> Unix.WEXITED 0
          in
          require "unexpected fixture client exit status"
            (Fixture.exited client_process = Some expected))

let () =
  match Mesh_platform.platform with
  | Linux ->
      if Array.length Sys.argv <> 3 then
        failwith "usage: ptyhost_harness_cleanup_test HARNESS DEFAULT_PTYHOST";
      let harness = Unix.realpath Sys.argv.(1) in
      let host = match Sys.getenv_opt "MESH_PTYHOST_CMD" with
        | Some path when path <> "" -> path
        | _ -> Sys.argv.(2)
      in
      let host = Unix.realpath host in
      List.iter (fun mode ->
        try run ~harness ~host mode; Printf.printf "interop cleanup %s: ok\n%!" (mode_name mode)
        with error -> failf "interop cleanup %s: %s" (mode_name mode) (Printexc.to_string error))
        [ Eof; Parent_term; Parent_kill; Adapter_term; Adapter_int ]
  | Macos | Other _ ->
      print_endline "interop cleanup skipped: Linux /proc process and fd identity checks"
