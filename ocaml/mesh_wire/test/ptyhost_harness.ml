(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A private PTY host for black-box clients. One JSON readiness line announces
   the socket and home. Closing stdin transfers cleanup to this process even
   if the client and its process group are gone. *)

module Fixture = Ptyhost_blackbox
module Platform = Mesh_platform

let executable path =
  try
    Unix.access path [ Unix.X_OK ];
    (Unix.stat path).st_kind = Unix.S_REG
  with Unix.Unix_error _ -> false

let host_command () =
  match Sys.getenv_opt "MESH_PTYHOST_CMD" with
  | Some path when path <> "" ->
      if Filename.is_relative path || not (executable path) then
        failwith "MESH_PTYHOST_CMD must be the absolute path of an executable";
      path
  | _ -> (
      let path =
        Option.value (Sys.getenv_opt "PATH") ~default:"/bin:/usr/bin"
      in
      let directories =
        if path = "" then [] else String.split_on_char ':' path
      in
      let candidates =
        directories
        |> List.map (fun dir ->
            Filename.concat (if dir = "" then "." else dir) "mesh-ptyhost")
      in
      match List.find_opt executable candidates with
      | Some path -> Unix.realpath path
      | None -> failwith "set MESH_PTYHOST_CMD or put mesh-ptyhost on PATH")

let host_environment ~home ~runtime =
  let override =
    [
      ("HOME", home);
      ("XDG_RUNTIME_DIR", runtime);
      ("MESH_PARENT_ONLY", "leak");
      ("MESH_TEST_INSTANCE", "1");
    ]
  in
  let inherited =
    Unix.environment () |> Array.to_list
    |> List.filter (fun entry ->
        not
          (List.exists
             (fun name -> String.starts_with ~prefix:(name ^ "=") entry)
             ("MESH_RUNTIME_DIR" :: List.map fst override)))
  in
  List.map (fun (name, value) -> name ^ "=" ^ value) override @ inherited
  |> Array.of_list

let start_host executable ~home ~runtime ~log =
  let cwd =
    match Sys.getenv_opt "DUNE_SOURCEROOT" with
    | Some root -> Filename.dirname root
    | None -> Sys.getcwd ()
  in
  let env = host_environment ~home ~runtime in
  match Unix.fork () with
  | 0 -> (
      try
        Sys.set_signal Sys.sigpipe Sys.Signal_default;
        Sys.set_signal Sys.sigint Sys.Signal_default;
        Sys.set_signal Sys.sigterm Sys.Signal_default;
        ignore (Unix.setsid ());
        let null =
          Unix.openfile "/dev/null" [ Unix.O_RDWR; Unix.O_CLOEXEC ] 0
        in
        Unix.dup2 null Unix.stdin;
        Unix.dup2 null Unix.stdout;
        Unix.close null;
        let errors =
          Unix.openfile log
            [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_CLOEXEC ]
            0o600
        in
        Unix.dup2 errors Unix.stderr;
        Unix.close errors;
        Unix.chdir cwd;
        Unix.execve executable [| executable |] env
      with exn ->
        prerr_endline (Printexc.to_string exn);
        Unix._exit 127)
  | pid -> Fixture.host pid

let snapshot () =
  match Platform.snapshot () with
  | Ok rows -> rows
  | Error error -> failwith (Platform.error_to_string error)

let still_same (row : Platform.process) =
  match Platform.process row.pid with
  | Ok current
    when current.incarnation = row.incarnation && current.sid = row.sid ->
      Some current
  | Ok _ | Error _ -> None

let owned_sessions host_pid =
  let rows = snapshot () in
  let has_surviving_member sid =
    List.exists
      (fun (row : Platform.process) -> row.sid = sid && row.state <> 'Z')
      rows
  in
  let leaders =
    List.filter_map
      (fun (row : Platform.process) ->
        if
          row.ppid = host_pid
          && (row.sid = row.pid
             (* Darwin's getsid can fail for a zombie. Its unreaped PID
                 cannot be reused, so a surviving session member proves it
                 was a session leader. *)
             || Platform.platform = Platform.Macos
                && row.sid = 0 && row.state = 'Z'
                && has_surviving_member row.pid)
          && Option.is_some (still_same row)
        then Some row.pid
        else None)
      rows
  in
  List.filter (fun (row : Platform.process) -> List.mem row.sid leaders) rows

let signal pid number =
  try Unix.kill pid number with Unix.Unix_error (Unix.ESRCH, _, _) -> ()

let until seconds ready =
  let deadline = Unix.gettimeofday () +. seconds in
  let rec loop () =
    if ready () then true
    else if Unix.gettimeofday () >= deadline then false
    else (
      Unix.sleepf 0.02;
      loop ())
  in
  loop ()

let stop_host (host : Fixture.host) =
  let exited () = Option.is_some (Fixture.exited host) in
  if not (exited ()) then begin
    signal host.pid Sys.sigterm;
    if not (until 2. exited) then begin
      signal host.pid Sys.sigkill;
      if not (until 5. exited) then failwith "private PTY host did not exit"
    end
  end

let stop_sessions rows =
  let known = ref rows in
  let gone () =
    if !known = [] then true
    else begin
      let current = snapshot () in
      (* Recheck an owned process after the snapshot, to distinguish a
         surviving session from a reused session ID. This also discovers
         children forked after the first snapshot. *)
      let sessions =
        List.filter_map
          (fun (row : Platform.process) ->
            if Option.is_some (still_same row) then Some row.sid else None)
          !known
      in
      let members =
        List.filter
          (fun (row : Platform.process) -> List.mem row.sid sessions)
          current
      in
      known := members;
      let live =
        List.filter (fun (row : Platform.process) -> row.state <> 'Z') members
      in
      List.iter
        (fun row ->
          Option.iter
            (fun (owned : Platform.process) -> signal owned.pid Sys.sigkill)
            (still_same row))
        live;
      live = []
    end
  in
  if not (until 5. gone) then failwith "private PTY session processes remain"

let wait_for_client stopping =
  let buffer = Bytes.create 256 in
  let rec wait () =
    if not !stopping then
      try
        match Unix.select [ Unix.stdin ] [] [] 0.1 with
        | [], _, _ -> wait ()
        | _ ->
            if Unix.read Unix.stdin buffer 0 (Bytes.length buffer) <> 0 then
              wait ()
      with Unix.Unix_error (Unix.EINTR, _, _) -> wait ()
  in
  wait ()

let run () =
  let stopping = ref false in
  let stop _ = stopping := true in
  ignore (Unix.setsid ());
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  Sys.set_signal Sys.sigterm (Sys.Signal_handle stop);
  Sys.set_signal Sys.sigint (Sys.Signal_handle stop);
  let executable = host_command () in
  let home =
    Filename.temp_dir ~temp_dir:(Test_scratch.short_temp_root ()) "pd-home-" ""
  in
  Fun.protect ~finally:(fun () -> Fixture.remove_tree home) @@ fun () ->
  let runtime = Filename.concat home "runtime" in
  let log = Filename.concat runtime "ptyhost.stderr" in
  Unix.mkdir runtime 0o700;
  let socket = Filename.concat runtime "session-mesh/ptyhost.sock" in
  let host = start_host executable ~home ~runtime ~log in
  let stop_owned_processes () =
    let children = ref [] in
    Fun.protect ~finally:(fun () -> stop_sessions !children) @@ fun () ->
    Fun.protect ~finally:(fun () -> stop_host host) @@ fun () ->
    (* While an exited child is unreaped, its PID cannot be reused.
       Once [exited] has reaped it, do not inspect that PID again. *)
    if Fixture.exited host = None then children := owned_sessions host.pid
  in
  Fun.protect ~finally:stop_owned_processes @@ fun () ->
  ignore
    (Fixture.wait_until "private PTY host readiness" 10. (fun () ->
         if !stopping then true
         else
           match Fixture.exited host with
           | None -> Fixture.answering socket
           | Some _ ->
               if Sys.file_exists log then
                 prerr_endline (Fixture.file_contents log);
               failwith "private PTY host exited before readiness"));
  if not !stopping then begin
    Yojson.Safe.to_channel stdout
      (`Assoc [ ("socket", `String socket); ("home", `String home) ]);
    print_newline ();
    wait_for_client stopping
  end

let () =
  match Array.to_list Sys.argv with
  | [ _; "--interop" ] -> run ()
  | _ ->
      prerr_endline "usage: ptyhost_harness --interop";
      exit 2
