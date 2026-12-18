(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Black-box checks of the native PTY host, given as the first argument (the
   path of its executable, taken as one path), over its socket only:
   - the optional [env] of a [new] request reaches the session next to a clean
     environment, an invalid one is refused whole, and [meta] comes back in
     [list];
   - a session's input queue never blocks the host: a program that does not
     read stalls only itself, queued input arrives whole and in order, an
     overflow drops whole frames and logs once per episode;
   - an exit is published promptly, even while the session's process lingers,
     and the process is reaped.
   Each case starts its own host in a private runtime directory. *)

open Ptyhost_blackbox

let host_argv = ref [||]
let mib = 1024 * 1024

(* Set in the host's own environment; must never reach a session. *)
let parent_only = "MESH_PARENT_ONLY=canary"
let parent_private = "PARENT_PRIVATE=canary"

type fixture = {
  home : string;
  socket_path : string;
  log : string;
  runtime : string;
  shell : string;
}

let with_host script f =
  let scratch =
    Filename.temp_dir
      ~temp_dir:(Test_scratch.short_temp_root ())
      "pty-envin-" ""
  in
  let fixture =
    {
      home = Filename.concat scratch "home";
      runtime = Filename.concat scratch "run";
      socket_path = Filename.concat scratch "run/session-mesh/ptyhost.sock";
      shell = Filename.concat scratch "session-program.sh";
      log = Filename.concat scratch "host.log";
    }
  in
  Unix.mkdir fixture.home 0o700;
  Unix.mkdir fixture.runtime 0o700;
  write_shell fixture.shell script;
  let log =
    Unix.openfile fixture.log
      [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_APPEND ]
      0o600
  in
  let started =
    host
    @@ start_host ~stderr:log
         ~environment:[ parent_only; parent_private ]
         !host_argv ~home:fixture.home ~runtime:fixture.runtime
         ~shell:fixture.shell
  in
  Unix.close log;
  let session_pids = ref [] in
  Fun.protect
    ~finally:(fun () ->
      stop started;
      List.iter
        (fun pid ->
          try Unix.kill (-pid) Sys.sigkill
          with Unix.Unix_error (Unix.ESRCH, _, _) -> ())
        !session_pids;
      remove_tree scratch)
    (fun () ->
      wait_answering fixture.socket_path;
      f fixture started session_pids)

let member key json = Yojson.Basic.Util.member key json

let sessions fixture =
  match request fixture.socket_path {|{"op":"list"}|} with
  | `List sessions -> sessions
  | _ -> failwith "list reply"

let names fixture =
  List.map
    (fun s -> Yojson.Basic.Util.to_string (member "name" s))
    (sessions fixture)

let pid_of fixture name =
  match
    List.find_opt (fun s -> member "name" s = `String name) (sessions fixture)
  with
  | Some s -> Yojson.Basic.Util.to_int (member "pid" s)
  | None -> Alcotest.failf "no session %s" name

let new_request ?cwd ?(extra = []) fixture name =
  `Assoc
    ([
       ("op", `String "new");
       ("name", `String name);
       ("cwd", `String (Option.value cwd ~default:fixture.home));
       ("command", `Null);
     ]
    @ extra)

let create ?cwd ?extra fixture session_pids name =
  let reply =
    request fixture.socket_path
      (Yojson.Basic.to_string (new_request ?cwd ?extra fixture name))
  in
  if reply <> `Assoc [ ("ok", `Bool true); ("name", `String name) ] then
    Alcotest.failf "new %s: %s" name (Yojson.Basic.to_string reply);
  session_pids := pid_of fixture name :: !session_pids

let gone fixture name = not (List.mem name (names fixture))

(* ------------------------------------------------------------------ env *)

(* The session program records its environment, then waits. *)
let env_program = "#!/bin/sh\nenv > \"$PWD/env.txt\"\nexec sleep 600\n"

let session_dir fixture name =
  let dir = Filename.concat fixture.home name in
  Unix.mkdir dir 0o700;
  dir

let environment_of dir =
  let path = Filename.concat dir "env.txt" in
  ignore
    (wait_until "environment recorded" 10. (fun () ->
         Sys.file_exists path
         && (Unix.stat path).Unix.st_size > 0
         && contains (file_contents path) "\n"));
  Unix.sleepf 0.1;
  List.filter_map
    (fun line ->
      match String.index_opt line '=' with
      | Some i ->
          Some
            ( String.sub line 0 i,
              String.sub line (i + 1) (String.length line - i - 1) )
      | None -> None)
    (String.split_on_char '\n' (file_contents path))

let env_reaches_the_shell () =
  with_host env_program (fun fixture _ session_pids ->
      let dir = session_dir fixture "e1" in
      create ~cwd:dir
        ~extra:
          [
            ( "env",
              `Assoc
                [
                  ("MESH_SESSION", `String "e1");
                  ("MESH_SESSION_TOKEN", `String "tok.en");
                ] );
          ]
        fixture session_pids "e1";
      let env = environment_of dir in
      Alcotest.(check (option string))
        "MESH_SESSION" (Some "e1")
        (List.assoc_opt "MESH_SESSION" env);
      Alcotest.(check (option string))
        "MESH_SESSION_TOKEN" (Some "tok.en")
        (List.assoc_opt "MESH_SESSION_TOKEN" env);
      Alcotest.(check (option string))
        "TERM" (Some "xterm-256color")
        (List.assoc_opt "TERM" env);
      Alcotest.(check (option string))
        "a host-only MESH_ variable is not inherited" None
        (List.assoc_opt "MESH_PARENT_ONLY" env);
      Alcotest.(check (option string))
        "a host-only variable is not inherited" None
        (List.assoc_opt "PARENT_PRIVATE" env))

let no_mesh_variable_without_env () =
  with_host env_program (fun fixture _ session_pids ->
      let dir = session_dir fixture "e2" in
      create ~cwd:dir fixture session_pids "e2";
      let mesh =
        List.filter
          (fun (key, _) -> String.starts_with ~prefix:"MESH_" key)
          (environment_of dir)
      in
      Alcotest.(check (list string)) "no MESH_ variable" [] (List.map fst mesh))

let invalid_envs =
  let s v = `String v in
  [
    ("PATH", `Assoc [ ("PATH", s "/evil") ]);
    ("LD_PRELOAD", `Assoc [ ("LD_PRELOAD", s "/x.so") ]);
    ("HOME", `Assoc [ ("HOME", s "/x") ]);
    ("TERM", `Assoc [ ("TERM", s "dumb") ]);
    ("SHELL", `Assoc [ ("SHELL", s "/x") ]);
    ("lower case", `Assoc [ ("mesh_session", s "x") ]);
    ("bare prefix", `Assoc [ ("MESH_", s "x") ]);
    ("number value", `Assoc [ ("MESH_SESSION", `Int 5) ]);
    ("null value", `Assoc [ ("MESH_SESSION", `Null) ]);
    ("NUL in value", `Assoc [ ("MESH_SESSION", s "a\000b") ]);
    ("= in key", `Assoc [ ("MESH_A=B", s "x") ]);
    ("list value", `Assoc [ ("MESH_SESSION", `List [ s "x" ]) ]);
    ("string", s "MESH_SESSION=x");
    ("list", `List [ s "MESH_SESSION" ]);
    ("number", `Int 5);
    ("numeric key", `Assoc [ ("1", s "x") ]);
    ( "33 entries",
      `Assoc (List.init 33 (fun i -> (Printf.sprintf "MESH_K%d" i, s "v"))) );
    ("5000-byte value", `Assoc [ ("MESH_SESSION", s (String.make 5000 'x')) ]);
  ]

let invalid_env_is_refused_whole () =
  with_host env_program (fun fixture _ _ ->
      List.iter
        (fun (label, env) ->
          let reply =
            request fixture.socket_path
              (Yojson.Basic.to_string
                 (new_request ~extra:[ ("env", env) ] fixture "bad"))
          in
          (match member "error" reply with
          | `String message when contains message "env" -> ()
          | _ ->
              Alcotest.failf "%s: expected an env error, got %s" label
                (Yojson.Basic.to_string reply));
          Alcotest.(check (list string))
            (label ^ ": nothing created")
            [] (names fixture))
        invalid_envs)

let fd_count pid = Array.length (Sys.readdir (Printf.sprintf "/proc/%d/fd" pid))

let settled_fd_count pid =
  let count = ref (fd_count pid) in
  let unchanged_since = ref (Unix.gettimeofday ()) in
  ignore
    (wait_until "descriptors stable" 2. (fun () ->
         let current = fd_count pid in
         if current <> !count then (
           count := current;
           unchanged_since := Unix.gettimeofday ());
         Unix.gettimeofday () -. !unchanged_since >= 0.1));
  !count

let refused_env_leaks_no_descriptor () =
  if not (Sys.file_exists "/proc/self/fd") then Alcotest.skip ();
  with_host env_program (fun fixture started _ ->
      (* The startup probe has answered, but its socket closes asynchronously. *)
      let before = settled_fd_count started.pid in
      for _ = 1 to 5 do
        let reply =
          request fixture.socket_path
            (Yojson.Basic.to_string
               (new_request
                  ~extra:[ ("env", `Assoc [ ("PATH", `String "/evil") ]) ]
                  fixture "x"))
        in
        if member "error" reply = `Null then Alcotest.fail "refused"
      done;
      (* The host closes each request's socket after replying, asynchronously. *)
      ignore
        (wait_until "descriptors back" 2. (fun () ->
             fd_count started.pid = before));
      Alcotest.(check int) "descriptor count" before (fd_count started.pid))

let meta_comes_back_in_list () =
  with_host env_program (fun fixture _ session_pids ->
      let meta =
        `Assoc [ ("agent", `String "claude"); ("nonce", `String "abc") ]
      in
      create ~cwd:(session_dir fixture "m1")
        ~extra:[ ("meta", meta) ]
        fixture session_pids "m1";
      match
        List.find_opt
          (fun s -> member "name" s = `String "m1")
          (sessions fixture)
      with
      | Some s ->
          Alcotest.(check string)
            "meta"
            (Yojson.Basic.to_string meta)
            (Yojson.Basic.to_string (member "meta" s))
      | None -> Alcotest.fail "m1 listed")

(* ---------------------------------------------------------------- input *)

let plain_bash = "#!/bin/sh\nexec /bin/bash --noprofile --norc -i\n"
let raw = "stty raw -echo -iexten"

let frame kind payload =
  let head = Bytes.create 5 in
  Bytes.set head 0 kind;
  Bytes.set_int32_be head 1 (Int32.of_int (String.length payload));
  Bytes.to_string head ^ payload

(* Blocking writes, bounded: a host that stopped reading fails the case. *)
let send socket data =
  let message = frame 'D' data in
  expect "input written whole"
    (Unix.write_substring socket message 0 (String.length message)
    = String.length message)

let read_frame socket =
  let head = read_exactly socket 5 in
  let payload =
    read_exactly socket (Int32.to_int (Bytes.get_int32_be head 1))
  in
  (Bytes.get head 0, Bytes.to_string payload)

type stream = {
  socket : Unix.file_descr;
  seen : Buffer.t;
  mutable exit : string option;
}

let attach fixture name =
  let socket = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Unix.setsockopt_float socket Unix.SO_RCVTIMEO 5.;
  Unix.setsockopt_float socket Unix.SO_SNDTIMEO 20.;
  Unix.connect socket (Unix.ADDR_UNIX fixture.socket_path);
  let request =
    frame 'C'
      (Yojson.Basic.to_string
         (`Assoc
            [
              ("op", `String "attach");
              ("name", `String name);
              ("rows", `Int 24);
              ("cols", `Int 80);
            ]))
  in
  ignore (Unix.write_substring socket request 0 (String.length request));
  let kind, payload = read_frame socket in
  expect "attached"
    (kind = 'C' && member "ok" (Yojson.Basic.from_string payload) = `Bool true);
  { socket; seen = Buffer.create 256; exit = None }

(* Read what is there within [timeout] seconds; data is kept, an exit frame
   recorded. *)
let pump stream timeout =
  (* A negative timeout would wait forever. *)
  match Unix.select [ stream.socket ] [] [] (Float.max 0. timeout) with
  | [], _, _ -> ()
  | _ -> (
      match read_frame stream.socket with
      | 'D', payload -> Buffer.add_string stream.seen payload
      | 'X', payload -> stream.exit <- Some payload
      | _ -> ()
      | exception Connection_closed ->
          if stream.exit = None then stream.exit <- Some "closed")

let read_until ?(timeout = 10.) stream needle =
  let deadline = Unix.gettimeofday () +. timeout in
  while not (contains (Buffer.contents stream.seen) needle) do
    let left = deadline -. Unix.gettimeofday () in
    if left <= 0. || stream.exit <> None then
      Alcotest.failf "%S not seen within %.0f s" needle timeout;
    pump stream left
  done;
  Buffer.clear stream.seen

let read_exit ?(timeout = 10.) stream =
  let deadline = Unix.gettimeofday () +. timeout in
  while stream.exit = None do
    let left = deadline -. Unix.gettimeofday () in
    if left <= 0. then Alcotest.failf "no exit frame within %.0f s" timeout;
    pump stream left
  done;
  Option.get stream.exit

let with_stream stream f =
  Fun.protect ~finally:(fun () -> Unix.close stream.socket) (fun () -> f stream)

let random_bytes length =
  String.init length (fun _ -> Char.chr (Random.int 256))

let work_dir fixture name = session_dir fixture name

(* The file has reached [size] bytes and nothing more arrives. *)
let file_settles path size =
  ignore
    (wait_until ("size of " ^ path) 20. (fun () ->
         Sys.file_exists path && (Unix.stat path).Unix.st_size >= size));
  Unix.sleepf 0.3;
  file_contents path

let drops fixture =
  List.filter
    (fun line -> contains line "input dropped")
    (String.split_on_char '\n' (file_contents fixture.log))

(* A session whose program is in raw mode and never reads its input. *)
let raw_idle fixture session_pids name =
  create fixture session_pids name;
  let stream = attach fixture name in
  send stream.socket "stty raw -echo; printf 'RE''ADY\\n'; sleep 600\r";
  read_until ~timeout:15. stream "READY";
  stream

let other_sessions_stay_live_during_a_stuck_paste () =
  with_host plain_bash (fun fixture _ session_pids ->
      with_stream (raw_idle fixture session_pids "stuck") (fun stuck ->
          create fixture session_pids "other";
          with_stream (attach fixture "other") (fun other ->
              send other.socket "printf 'PRO''MPT\\n'\r";
              read_until other "PROMPT";
              send stuck.socket (String.make mib 'x');
              Unix.sleepf 0.5;
              send other.socket "echo ok-'B'\r";
              read_until ~timeout:2. other "ok-B")))

let kill_works_during_a_stuck_paste () =
  with_host plain_bash (fun fixture _ session_pids ->
      with_stream (raw_idle fixture session_pids "stuck") (fun stuck ->
          send stuck.socket (String.make mib 'x');
          Unix.sleepf 0.5;
          let start = Unix.gettimeofday () in
          let reply =
            request fixture.socket_path {|{"op":"kill","name":"stuck"}|}
          in
          Alcotest.(check string)
            "kill reply" {|{"ok":true}|}
            (Yojson.Basic.to_string reply);
          if Unix.gettimeofday () -. start > 1. then
            Alcotest.fail "kill answered late";
          ignore (wait_until "stuck gone" 3. (fun () -> gone fixture "stuck"))))

let queued_input_is_delivered_whole_and_in_order () =
  with_host plain_bash (fun fixture _ session_pids ->
      let cwd = work_dir fixture "fidelity" in
      create ~cwd fixture session_pids "fidelity";
      with_stream (attach fixture "fidelity") (fun stream ->
          send stream.socket
            (Printf.sprintf
               "%s; printf 'RE''ADY\\n'; head -c %d > out.bin; printf \
                'DO''NE\\n'\r"
               raw (3 * mib));
          read_until ~timeout:15. stream "READY";
          let payload = random_bytes (3 * mib) in
          for i = 0 to 2 do
            send stream.socket (String.sub payload (i * mib) mib)
          done;
          read_until ~timeout:20. stream "DONE";
          Alcotest.(check bool)
            "out.bin is the payload" true
            (file_contents (Filename.concat cwd "out.bin") = payload)))

let overflow_drops_whole_frames_and_logs_once () =
  with_host plain_bash (fun fixture _ session_pids ->
      let cwd = work_dir fixture "overflow" in
      create ~cwd fixture session_pids "overflow";
      with_stream (attach fixture "overflow") (fun stream ->
          send stream.socket
            (Printf.sprintf
               "%s; printf 'RE''ADY\\n'; while [ ! -e go ]; do sleep 0.1; \
                done; cat > out.bin\r"
               raw);
          read_until ~timeout:15. stream "READY";
          let a = random_bytes (6 * mib)
          and b = random_bytes (3 * mib)
          and c = random_bytes 1024 in
          send stream.socket a;
          send stream.socket b (* 6 + 3 MiB is over the queue's capacity *);
          send stream.socket b (* the same episode: dropped, not logged again *);
          close_out (open_out (Filename.concat cwd "go"));
          let out = Filename.concat cwd "out.bin" in
          Alcotest.(check bool)
            "only the first frame" true
            (file_settles out (String.length a) = a);
          send stream.socket c;
          Alcotest.(check bool)
            "then the next frame" true
            (file_settles out (String.length a + String.length c) = a ^ c);
          Alcotest.(check (list string))
            "session kept" [ "overflow" ] (names fixture);
          match drops fixture with
          | [ line ] ->
              expect ("names the session: " ^ line) (contains line "overflow")
          | lines ->
              Alcotest.failf "%d drop lines:\n%s" (List.length lines)
                (file_contents fixture.log)))

let overflow_log_rearms_after_the_queue_drains () =
  with_host plain_bash (fun fixture _ session_pids ->
      let cwd = work_dir fixture "rearm" in
      let path name = Filename.concat cwd name in
      create ~cwd fixture session_pids "rearm";
      with_stream (attach fixture "rearm") (fun stream ->
          send stream.socket
            (Printf.sprintf
               "%s; printf 'RE''ADY\\n'; while [ ! -e go1 ]; do sleep 0.1; \
                done; head -c %d > first.bin; touch ready2; while [ ! -e go2 \
                ]; do sleep 0.1; done; head -c %d > second.bin; printf \
                'DO''NE\\n'\r"
               raw (6 * mib) (6 * mib));
          read_until ~timeout:15. stream "READY";
          let first = random_bytes (6 * mib)
          and second = random_bytes (6 * mib)
          and overflow = random_bytes (3 * mib) in
          send stream.socket first;
          send stream.socket overflow;
          close_out (open_out (path "go1"));
          Alcotest.(check bool)
            "first" true
            (file_settles (path "first.bin") (String.length first) = first);
          ignore
            (wait_until "ready2" 10. (fun () -> Sys.file_exists (path "ready2")));
          send stream.socket second;
          send stream.socket overflow;
          close_out (open_out (path "go2"));
          Alcotest.(check bool)
            "second" true
            (file_settles (path "second.bin") (String.length second) = second);
          read_until ~timeout:15. stream "DONE";
          Alcotest.(check int)
            "one drop line per episode" 2
            (List.length (drops fixture))))

let input_to_an_exited_program_is_harmless () =
  with_host plain_bash (fun fixture started session_pids ->
      create fixture session_pids "leaver";
      (* The exit is read on a connection that writes nothing: the flooding
         one can find the host's end closed in the middle of a write. *)
      with_stream (attach fixture "leaver") (fun reader ->
          with_stream (attach fixture "leaver") (fun writer ->
              send writer.socket "exit 0\r";
              send_to_retired (fun () ->
                  for _ = 1 to 64 do
                    send writer.socket (String.make 65536 'y')
                  done);
              Alcotest.(check string)
                "exit frame" {|{"code":0}|}
                (Yojson.Basic.to_string
                   (Yojson.Basic.from_string (read_exit reader)));
              ignore
                (wait_until "leaver gone" 5. (fun () -> gone fixture "leaver"));
              expect "host still running" (exited started = None);
              Alcotest.(check (list string)) "no session" [] (names fixture))))

let new_with_a_command_types_it () =
  with_host plain_bash (fun fixture _ session_pids ->
      let reply =
        request fixture.socket_path
          (Yojson.Basic.to_string
             (`Assoc
                [
                  ("op", `String "new");
                  ("name", `String "typed");
                  ("cwd", `String fixture.home);
                  ("command", `String "echo typed-$((1+1))");
                ]))
      in
      expect "created" (member "ok" reply = `Bool true);
      session_pids := pid_of fixture "typed" :: !session_pids;
      with_stream (attach fixture "typed") (fun stream ->
          read_until ~timeout:12. stream "typed-2"))

let long_startup_arguments_survive_a_canonical_shell () =
  with_host "#!/bin/sh\nstty icanon\nexec /bin/sh -i\n" (fun fixture _ session_pids ->
      let output = Filename.concat fixture.home "prompt" in
      let prompt = String.concat "" (List.init 330 (fun _ -> "déjà vu ' $(exit 27)\t\n")) in
      expect "prompt crosses a canonical line boundary" (String.length prompt > 4096);
      expect "prompt fits the request limit" (String.length prompt <= 8192);
      let program =
        G7b_py.shlex_join
          [ "/bin/sh"; "-c";
            {|test -z "${MESH_STARTUP_CHUNK_0+x}" && printf '%s' "$2" > "$1.tmp" && mv "$1.tmp" "$1"|};
            "capture-prompt"; output ]
      in
      let line, env =
        match G7b_launch.startup_command ~env_slots:4 program [ prompt ] with
        | Ok launch -> launch
        | Error cause -> Alcotest.fail (G7b_error.message cause)
      in
      expect "only a short printable line reaches the PTY"
        (String.length line < 1024 && String.for_all (fun c -> c >= ' ' && c <= '~') line);
      expect "every spawn value meets the host's UTF-8 limit"
        (List.length env > 1
        && List.for_all (fun (_, value) -> String.is_valid_utf_8 value && String.length value <= 4096) env);
      let reply =
        request fixture.socket_path
          (Yojson.Basic.to_string
             (`Assoc
                [ ("op", `String "new"); ("name", `String "startup"); ("cwd", `String fixture.home);
                  ("command", `String line);
                  ("env", `Assoc (List.map (fun (key, value) -> (key, `String value)) env)) ]))
      in
      expect "created" (member "ok" reply = `Bool true);
      session_pids := pid_of fixture "startup" :: !session_pids;
      ignore (wait_until "the CLI wrote the full argument" 12. (fun () -> Sys.file_exists output));
      Alcotest.(check string) "the CLI receives one byte-exact argument"
        prompt (In_channel.with_open_bin output In_channel.input_all))

(* --------------------------------------------------------------- exits *)

let at_prompt fixture session_pids name =
  create fixture session_pids name;
  let pid = pid_of fixture name in
  let stream = attach fixture name in
  send stream.socket "printf 'PRO''MPT\\n'\r";
  read_until stream "PROMPT";
  (stream, pid)

(* Master end-of-file while the session's process lives on, holding no
   terminal descriptor: the host stays responsive, publishes the exit after
   its grace period, and reaps the process when it ends. *)
let slow_exit_keeps_the_host_live_and_leaves_no_zombie () =
  with_host plain_bash (fun fixture _ session_pids ->
      let stream, pid = at_prompt fixture session_pids "slow" in
      with_stream stream (fun stream ->
          send stream.socket
            "exec sh -c 'exec </dev/null >/dev/null 2>&1; sleep 4'\r";
          let eof_at = Unix.gettimeofday () in
          let latencies = ref [] in
          let exit_at = ref None in
          while
            Unix.gettimeofday () -. eof_at < 2.4
            || (!exit_at = None && Unix.gettimeofday () -. eof_at < 6.)
          do
            let start = Unix.gettimeofday () in
            ignore (sessions fixture);
            latencies := (Unix.gettimeofday () -. start) :: !latencies;
            let until = Unix.gettimeofday () +. 0.2 in
            while Unix.gettimeofday () < until do
              if !exit_at = None then (
                pump stream (until -. Unix.gettimeofday ());
                if stream.exit <> None then
                  exit_at := Some (Unix.gettimeofday ()))
              else Unix.sleepf (max 0. (until -. Unix.gettimeofday ()))
            done
          done;
          let worst = List.fold_left max 0. !latencies in
          if List.length !latencies < 8 || worst >= 0.3 then
            Alcotest.failf "%d list requests, slowest %.3f s"
              (List.length !latencies) worst;
          (match !exit_at with
          | None -> Alcotest.fail "no exit frame within 6 s"
          | Some at ->
              let after = at -. eof_at in
              let exit_frame =
                Yojson.Basic.from_string (Option.get stream.exit)
              in
              (* Linux reports PTY EOF after the descriptors close, then the
                 host publishes an unknown exit after its two-second grace.
                 macOS keeps the master readable until the child exits, so
                 the host publishes its actual status at four seconds. *)
              let expected =
                match Mesh_platform.platform with
                | Mesh_platform.Macos ->
                    exit_frame = `Assoc [ ("code", `Int 0) ]
                    && after >= 3.5 && after <= 4.8
                | Mesh_platform.Linux | Mesh_platform.Other _ ->
                    exit_frame = `Assoc [ ("code", `Null) ]
                    && after >= 1.8 && after <= 3.0
              in
              if not expected
              then
                Alcotest.failf "exit published %.2f s with frame %s" after
                  (Yojson.Basic.to_string exit_frame));
          expect "name freed" (gone fixture "slow");
          (* [kill pid 0] succeeds on a zombie: not alive means reaped. *)
          ignore (wait_until "process reaped" 8. (fun () -> not (alive pid)))))

let normal_exit_is_prompt_and_frees_the_name () =
  with_host plain_bash (fun fixture _ session_pids ->
      let stream, _ = at_prompt fixture session_pids "quick" in
      with_stream stream (fun stream ->
          send stream.socket "exit 3\r";
          let start = Unix.gettimeofday () in
          let code = read_exit ~timeout:5. stream in
          if Unix.gettimeofday () -. start >= 1. then
            Alcotest.fail "exit published late";
          Alcotest.(check string)
            "exit code" {|{"code":3}|}
            (Yojson.Basic.to_string (Yojson.Basic.from_string code));
          create fixture session_pids "quick"))

let () =
  let argv = Sys.argv in
  if Array.length argv < 2 then
    invalid_arg
      "usage: ptyhost_env_input_test HOST_EXECUTABLE [alcotest options]";
  host_argv := [| argv.(1) |];
  Random.self_init ();
  (* A write to a connection the host closed must fail, not end the run. *)
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  Alcotest.run
    ~argv:
      (Array.append [| argv.(0) |] (Array.sub argv 2 (Array.length argv - 2)))
    "PTY host env and input"
    [
      ( "env",
        [
          Alcotest.test_case "env reaches the shell, the host's own does not"
            `Quick env_reaches_the_shell;
          Alcotest.test_case "no MESH_ variable without env" `Quick
            no_mesh_variable_without_env;
          Alcotest.test_case "an invalid env is refused whole" `Quick
            invalid_env_is_refused_whole;
          Alcotest.test_case "a refused env leaks no descriptor" `Quick
            refused_env_leaks_no_descriptor;
          Alcotest.test_case "meta comes back in list" `Quick
            meta_comes_back_in_list;
        ] );
      ( "input",
        [
          Alcotest.test_case "other sessions stay live during a stuck paste"
            `Quick other_sessions_stay_live_during_a_stuck_paste;
          Alcotest.test_case "kill works during a stuck paste" `Quick
            kill_works_during_a_stuck_paste;
          Alcotest.test_case "queued input is delivered whole and in order"
            `Quick queued_input_is_delivered_whole_and_in_order;
          Alcotest.test_case "an overflow drops whole frames, logged once"
            `Quick overflow_drops_whole_frames_and_logs_once;
          Alcotest.test_case "the overflow log re-arms after the queue drains"
            `Quick overflow_log_rearms_after_the_queue_drains;
          Alcotest.test_case "input to an exited program is harmless" `Quick
            input_to_an_exited_program_is_harmless;
          Alcotest.test_case "new with a command types it" `Quick
            new_with_a_command_types_it;
          Alcotest.test_case "a long startup argument survives canonical input" `Quick
            long_startup_arguments_survive_a_canonical_shell;
        ] );
      ( "exit",
        [
          Alcotest.test_case
            "a slow exit keeps the host live and leaves no zombie" `Quick
            slow_exit_keeps_the_host_live_and_leaves_no_zombie;
          Alcotest.test_case "a normal exit is prompt and frees the name" `Quick
            normal_exit_is_prompt_and_frees_the_name;
        ] );
    ]
