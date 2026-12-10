(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The PTY host's read-only [observe] operation, driven from outside over the
   host socket. The host is the executable given as the first argument; each
   session runs an interactive /bin/sh. Output markers are computed by the
   shell ([$((40+2))]) so that the echo of the typed command never contains
   them. *)

open Ptyhost_blackbox

let host_argv = ref [||]
let member = Yojson.Basic.Util.member

type fixture = { home : string; runtime : string; socket_path : string }

let with_host ?(environment = []) f =
  let scratch = Test_scratch.private_directory "pty-observe-" in
  let fixture =
    {
      home = Filename.concat scratch "home";
      runtime = Filename.concat scratch "run";
      socket_path = Filename.concat scratch "run/session-mesh/ptyhost.sock";
    }
  in
  List.iter
    (fun dir -> Unix.mkdir (Filename.concat scratch dir) 0o700)
    [ "home"; "run" ];
  let shell = Filename.concat scratch "shell.sh" in
  write_shell shell "#!/bin/sh\nexec /bin/sh -i\n";
  let pid =
    host
      (start_host ~environment !host_argv ~home:fixture.home
         ~runtime:fixture.runtime ~shell)
  in
  Fun.protect
    ~finally:(fun () ->
      stop pid;
      remove_tree scratch)
    (fun () ->
      wait_answering fixture.socket_path;
      f fixture)

let send fixture fields =
  request fixture.socket_path (Yojson.Basic.to_string (`Assoc fields))

let sessions fixture =
  match request fixture.socket_path {|{"op":"list"}|} with
  | `List sessions -> sessions
  | other -> failwith ("list: " ^ Yojson.Basic.to_string other)

let the_session fixture name =
  match
    List.find_opt (fun s -> member "name" s = `String name) (sessions fixture)
  with
  | Some session -> session
  | None -> failwith ("no session " ^ name)

let create fixture name command =
  let reply =
    send fixture
      [
        ("op", `String "new");
        ("name", `String name);
        ("cwd", `String fixture.home);
        ("command", `String command);
      ]
  in
  expect ("created " ^ name) (member "ok" reply = `Bool true);
  member "created" (the_session fixture name)

let touch fixture name =
  close_out (open_out (Filename.concat fixture.home name))

let write_frame socket kind payload =
  let head = Bytes.create 5 in
  Bytes.set head 0 kind;
  Bytes.set_int32_be head 1 (Int32.of_int (String.length payload));
  let data = Bytes.to_string head ^ payload in
  expect "whole frame sent"
    (Unix.write_substring socket data 0 (String.length data)
    = String.length data)

let connect fixture =
  let socket = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Unix.connect socket (Unix.ADDR_UNIX fixture.socket_path);
  socket

(* A frame, or [None] at the end of the stream. *)
let next_frame ?(timeout = 10.) socket =
  let deadline = Unix.gettimeofday () +. timeout in
  let read length =
    let bytes = Bytes.create length in
    let rec fill offset =
      if offset < length then (
        let remaining = deadline -. Unix.gettimeofday () in
        if remaining <= 0. || Unix.select [ socket ] [] [] remaining = ([], [], [])
        then failwith "observer frame timed out";
        match Unix.read socket bytes offset (length - offset) with
        | 0 -> raise Connection_closed
        | count -> fill (offset + count))
    in
    fill 0;
    bytes
  in
  match read 5 with
  | exception (Connection_closed | Unix.Unix_error (Unix.ECONNRESET, _, _)) ->
      (* The host closes an observer with our unread bytes pending: a reset. *)
      None
  | head ->
      let length = Int32.to_int (Bytes.get_int32_be head 1) in
      Some (Bytes.get head 0, Bytes.to_string (read length))

let observe_fields ?(replay = "snapshot") name created =
  [
    ("op", `String "observe");
    ("name", `String name);
    ("created", created);
    ("replay", `String replay);
  ]

(* An observer and its answer: the parsed C frame. *)
let observe_raw fixture payload =
  let socket = connect fixture in
  write_frame socket 'C' payload;
  match next_frame socket with
  | Some ('C', reply) -> (socket, Yojson.Basic.from_string reply)
  | _ -> failwith "observe: no C reply"

let observe ?replay fixture name created =
  let socket, reply =
    observe_raw fixture
      (Yojson.Basic.to_string (`Assoc (observe_fields ?replay name created)))
  in
  expect
    ("observe accepted: " ^ Yojson.Basic.to_string reply)
    (member "ok" reply = `Bool true);
  (socket, reply)

(* The request parser on its own: the wire vector's observe frame, and shapes
   the host refuses before it looks for a session. *)
let parser () =
  let vectors =
    List.find Sys.file_exists
      [
        "../mesh_wire/test/wire-vectors-v1.json";
        "mesh_wire/test/wire-vectors-v1.json";
      ]
  in
  let text_of_hex hex =
    String.init
      (String.length hex / 2)
      (fun i -> Char.chr (int_of_string ("0x" ^ String.sub hex (2 * i) 2)))
  in
  let payload =
    Yojson.Basic.Util.(
      member "frames" (Yojson.Basic.from_file vectors) |> to_list)
    |> List.map (fun frame ->
        text_of_hex Yojson.Basic.Util.(member "payload_hex" frame |> to_string))
    |> List.find (fun text -> contains text "\"observe\"")
  in
  let parse text =
    match Yojson.Basic.from_string text with
    | `Assoc fields -> Mesh_pty_support.Mesh_pty_protocol.observe_request fields
    | _ -> None
  in
  expect "the wire vector parses"
    (parse payload
    = Some
        {
          Mesh_pty_support.Mesh_pty_protocol.name = "alpha";
          created = 1764950400.25;
          replay = true;
        });
  expect "an integral created"
    (parse {|{"op":"observe","name":"a","created":17,"replay":"none"}|}
    = Some
        {
          Mesh_pty_support.Mesh_pty_protocol.name = "a";
          created = 17.;
          replay = false;
        });
  List.iter
    (fun text -> expect ("refused: " ^ text) (parse text = None))
    [
      {|{"op":"observe","name":"a","created":9007199254740993,"replay":"none"}|};
      {|{"op":"observe","name":"","created":1.5,"replay":"none"}|};
      {|{"op":"observe","name":"a","created":-1.5,"replay":"none"}|};
      {|{"op":"observe","name":"a","created":1.5,"replay":true}|};
      {|{"op":"attach","name":"a","created":1.5,"replay":"none"}|};
      {|{"op":"observe","name":"a","created":1.5,"replay":"none","replay":"none"}|};
    ]

(* Read D frames until [marker] shows in their bytes; fail on any frame other
   than D. Returns the bytes read. *)
let read_until ?(seen = "") socket marker =
  let buffer = Buffer.create 4096 in
  Buffer.add_string buffer seen;
  let deadline = Unix.gettimeofday () +. 10. in
  while not (contains (Buffer.contents buffer) marker) do
    if Unix.gettimeofday () > deadline then failwith ("no " ^ marker);
    match next_frame socket with
    | Some ('D', bytes) -> Buffer.add_string buffer bytes
    | Some (kind, _) -> failwith (Printf.sprintf "unexpected %c frame" kind)
    | None -> failwith ("stream ended before " ^ marker)
  done;
  Buffer.contents buffer

let refusals () =
  with_host (fun fixture ->
      let created = create fixture "obs" "sleep 30" in
      let refused label payload =
        let socket, reply = observe_raw fixture payload in
        expect
          (label ^ ": " ^ Yojson.Basic.to_string reply)
          (reply = `Assoc [ ("ok", `Bool false); ("outcome", `String "denied") ]);
        expect (label ^ ": closed after the refusal") (next_frame socket = None);
        Unix.close socket
      in
      let json fields = Yojson.Basic.to_string (`Assoc fields) in
      let created_text = Yojson.Basic.to_string created in
      refused "absent name" (json (observe_fields "nobody" created));
      refused "another incarnation" (json (observe_fields "obs" (`Float 1.5)));
      refused "unknown replay"
        (json (observe_fields ~replay:"all" "obs" created));
      refused "missing replay"
        (json
           [
             ("op", `String "observe");
             ("name", `String "obs");
             ("created", created);
           ]);
      refused "extra key"
        (json (observe_fields "obs" created @ [ ("rows", `Int 24) ]));
      refused "created as text"
        (json (observe_fields "obs" (`String created_text)));
      refused "repeated key"
        (Printf.sprintf
           {|{"op":"observe","name":"obs","name":"obs","created":%s,"replay":"none"}|}
           created_text);
      expect "nothing attached"
        (member "attached" (the_session fixture "obs") = `Int 0))

(* Replay, then live output, in order; the observer is never counted and
   receives no size frame. *)
let replay_then_live () =
  with_host (fun fixture ->
      let created =
        create fixture "obs"
          "echo obs-before-$((40+2)); while [ ! -f \"$HOME/go\" ]; do sleep \
           0.05; done; echo obs-after-$((40+3))"
      in
      let rec settled attempts =
        let socket, reply = observe fixture "obs" created in
        let replay_bytes =
          match member "replay_bytes" reply with `Int n -> n | _ -> -1
        in
        expect "created echoed" (member "created" reply = created);
        let replay =
          if replay_bytes = 0 then ""
          else
            match next_frame socket with
            | Some ('D', bytes) ->
                expect "replay_bytes counts the replay"
                  (String.length bytes = replay_bytes);
                bytes
            | _ -> failwith "replay is not one D frame"
        in
        if contains replay "obs-before-42" then (socket, replay)
        else if attempts = 0 then failwith "no replay"
        else (
          Unix.close socket;
          Unix.sleepf 0.05;
          settled (attempts - 1))
      in
      let socket, replay = settled 200 in
      let live, _ = observe ~replay:"none" fixture "obs" created in
      expect "observers are not attached"
        (member "attached" (the_session fixture "obs") = `Int 0);
      touch fixture "go";
      let after = read_until socket "obs-after-43" in
      expect "live output does not repeat the replay"
        (not (contains after "obs-before-42"));
      let live_bytes = read_until live "obs-after-43" in
      expect "replay none sends no history"
        (not (contains live_bytes "obs-before-42"));
      expect "still not attached"
        (member "attached" (the_session fixture "obs") = `Int 0);
      Unix.close socket;
      Unix.close live)

let trace_lines fixture =
  let path = Filename.concat fixture.runtime "session-mesh/trace.ndjson" in
  List.filter (( <> ) "") (String.split_on_char '\n' (file_contents path))

let families fixture family =
  List.length
    (List.filter
       (fun line -> contains line (Printf.sprintf "\"family\":\"%s\"" family))
       (trace_lines fixture))

(* A frame from an observer closes it and never reaches the terminal: the
   host's own observation records no input and no resize, while an ordinary
   attachment's input, typed afterwards as a control, is recorded and runs. *)
let observer_frames_never_reach_the_terminal () =
  with_host ~environment:[ "MESH_PTY_OBSERVE_BASENAME=trace.ndjson" ]
    (fun fixture ->
      let created = create fixture "obs" "echo ready-$((1+1))" in
      let watcher, _ = observe fixture "obs" created in
      ignore (read_until watcher "ready-2");
      List.iter
        (fun (kind, payload) ->
          let intruder, _ = observe ~replay:"none" fixture "obs" created in
          write_frame intruder kind payload;
          expect
            (Printf.sprintf "a %c frame closes the observer" kind)
            (match next_frame ~timeout:5. intruder with
            | None -> true
            | Some ('D', _) -> next_frame ~timeout:5. intruder = None
            | Some _ -> false);
          Unix.close intruder)
        [
          ('D', "echo injected-$((2+2))\n");
          ('I', "\000\000\000\001echo injected-$((2+2))\n");
          ('R', {|{"rows":10,"cols":20}|});
          ('C', {|{"op":"kill","name":"obs"}|});
        ];
      ignore
        (wait_until "observation flushed" 5. (fun () ->
             List.length (trace_lines fixture) > 1));
      Unix.sleepf 0.3;
      expect "no input recorded" (families fixture "input" = 0);
      expect "no resize recorded" (families fixture "resize" = 0);
      expect "the session survived"
        (member "attached" (the_session fixture "obs") = `Int 0);
      (* Control: an attachment's keystrokes are recorded and run. *)
      let desk = connect fixture in
      write_frame desk 'C' {|{"op":"attach","name":"obs"}|};
      write_frame desk 'D' "echo control-$((3+4))\n";
      let seen = read_until watcher "control-7" in
      ignore
        (wait_until "control input recorded" 5. (fun () ->
             families fixture "input" > 0));
      expect "the observers' bytes never ran" (not (contains seen "injected-4"));
      Unix.close desk;
      Unix.close watcher)

(* The exit frame reaches observers, then the stream ends. *)
let exit_is_delivered () =
  with_host (fun fixture ->
      let created =
        create fixture "obs"
          "while [ ! -f \"$HOME/end\" ]; do sleep 0.05; done; exit 3"
      in
      let socket, _ = observe ~replay:"none" fixture "obs" created in
      touch fixture "end";
      let rec until_exit () =
        match next_frame socket with
        | Some ('D', _) -> until_exit ()
        | Some ('X', payload) ->
            expect ("exit code: " ^ payload)
              (member "code" (Yojson.Basic.from_string payload) = `Int 3)
        | Some (kind, _) -> failwith (Printf.sprintf "unexpected %c frame" kind)
        | None -> failwith "stream ended without X"
      in
      until_exit ();
      expect "then the stream ends" (next_frame socket = None);
      Unix.close socket)

(* An observer that does not read loses its stream when its own queue
   overflows; another observer and the session go on. *)
let overflow_aborts_only_that_observer () =
  with_host (fun fixture ->
      (* Nine MiB still exceeds the observer's eight MiB queue cap, with less
         producer work before the fast observer's deadline on a loaded runner. *)
      let chunk_size = 1_048_576 and chunks = 9 in
      let chunk = open_out_bin (Filename.concat fixture.home "chunk") in
      output_string chunk (String.make chunk_size 'a');
      close_out chunk;
      let created =
        create fixture "obs"
          (Printf.sprintf
             "while [ ! -f \"$HOME/flood\" ]; do sleep 0.05; done; \
              i=0; while [ \"$i\" -lt %d ]; do cat \"$HOME/chunk\"; \
              i=$((i+1)); sleep 0.01; done; echo flood-done-$((1+1)); sleep 30"
             chunks)
      in
      let slow, _ = observe ~replay:"none" fixture "obs" created in
      Unix.setsockopt_int slow Unix.SO_RCVBUF 4096;
      let fast, _ = observe ~replay:"none" fixture "obs" created in
      touch fixture "flood";
      (* Pace the producer so a healthy observer can drain on a slower CI
         runner while an unread observer still exceeds its 8 MB queue. *)
      let tail = ref "" and total = ref 0 in
      let deadline = Unix.gettimeofday () +. 45. in
      while not (contains !tail "flood-done-2") do
        if Unix.gettimeofday () > deadline then
          failwith
            (Printf.sprintf "fast observer starved after %d bytes (tail %S)"
               !total !tail);
        match next_frame fast with
        | Some ('D', bytes) ->
            total := !total + String.length bytes;
            let joined = !tail ^ bytes in
            tail :=
              String.sub joined
                (max 0 (String.length joined - 64))
                (min 64 (String.length joined))
        | _ -> failwith "fast observer lost its stream"
      done;
      expect "the fast observer read the whole flood"
        (!total >= chunk_size * chunks);
      let slow_total = ref 0 and slow_tail = ref "" in
      let rec drain () =
        match next_frame ~timeout:10. slow with
        | exception
            (Connection_closed | Unix.Unix_error (Unix.ECONNRESET, _, _)) ->
            (* An overflowing observer can be cut during a frame payload. *)
            ()
        | Some (_, bytes) ->
            slow_total := !slow_total + String.length bytes;
            let joined = !slow_tail ^ bytes in
            slow_tail :=
              String.sub joined
                (max 0 (String.length joined - 64))
                (min 64 (String.length joined));
            drain ()
        | None -> ()
      in
      drain ();
      expect "the slow observer was cut, not delivered everything"
        (!slow_total < chunk_size * chunks
        && not (contains !slow_tail "flood-done-2"));
      expect "the session goes on"
        (member "attached" (the_session fixture "obs") = `Int 0);
      Unix.close slow;
      Unix.close fast)

let () =
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  host_argv := [| Sys.argv.(1) |];
  Alcotest.run
    ~argv:[| Sys.argv.(0) |]
    "ptyhost observe"
    [
      ( "observe",
        [
          Alcotest.test_case "request parser" `Quick parser;
          Alcotest.test_case "refusals" `Quick refusals;
          Alcotest.test_case "replay then live, never attached" `Quick
            replay_then_live;
          Alcotest.test_case "observer frames never reach the terminal" `Quick
            observer_frames_never_reach_the_terminal;
          Alcotest.test_case "exit is delivered" `Quick exit_is_delivered;
          Alcotest.test_case "overflow aborts only that observer" `Slow
            overflow_aborts_only_that_observer;
        ] );
    ]
