(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* One connection over real loopback sockets, through Ws_http.run: closing
   handshakes, heartbeat, a peer that does not read, atomic frames when a
   sender is cancelled, and the end of the HTTP connection after the socket. *)

open Ws_test_support

let check = Alcotest.check

type env = {
  net : [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  port : int;
  endings : (string * Ws_conn.ending) Eio.Stream.t;
}

let quick =
  {
    Ws_conn.default_config with
    heartbeat = None;
    close_timeout = 0.5;
    max_message = 1024 * 1024;
  }

(* ---------------------------------------------------------------- apps *)

let rec echo conn =
  match Ws_conn.receive conn with
  | Ok (Text s) -> (
      match Ws_frame.Out.text s with
      | Ok f -> (
          match Ws_conn.send conn f with
          | Ok () -> echo conn
          | Error _ -> Ws_close.Normal)
      | Error `Invalid_utf8 -> Internal_error)
  | Ok (Binary s) -> (
      match Ws_conn.send conn (Ws_frame.Out.binary s) with
      | Ok () -> echo conn
      | Error _ -> Normal)
  | Error _ -> Normal

let big = String.make (256 * 1024) 'f'

(* Sends without end until [after] seconds, then ends with 1008. *)
let flood clock after conn =
  Eio.Fiber.first
    (fun () ->
      let rec loop () =
        match Ws_conn.send conn (Ws_frame.Out.binary big) with
        | Ok () -> loop ()
        | Error _ -> Ws_close.Normal
      in
      loop ())
    (fun () ->
      Eio.Time.sleep clock after;
      Ws_close.Policy_logout)

(* Two senders of whole frames of one letter each; the first is cancelled
   while it waits for room in the queue. *)
let racing clock conn =
  let frame c = Ws_frame.Out.binary (String.make 100_000 c) in
  Eio.Fiber.both
    (fun () ->
      ignore
        (Eio.Time.with_timeout clock 0.2 (fun () ->
             let rec loop () =
               match Ws_conn.send conn (frame 'a') with
               | Ok () -> loop ()
               | Error _ -> Ok ()
             in
             loop ())))
    (fun () ->
      for _ = 1 to 20 do
        ignore (Ws_conn.send conn (frame 'b'))
      done);
  Ws_close.Normal

let serve ~sw ~net ~clock ~endings ?max_connections apps =
  let socket =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:16 net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, 0))
  in
  let port =
    match Eio.Net.listening_addr socket with
    | `Tcp (_, p) -> p
    | `Unix _ -> assert false
  in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Ws_http.run ~clock
        ~limits:
          (match max_connections with
          | None -> Ws_http.default_limits
          | Some max_connections ->
              { Ws_http.default_limits with max_connections })
        socket
        ~on_error:(fun e ->
          Printf.eprintf "server: %s\n%!" (Printexc.to_string e))
        (fun connection _ request _ ->
          let path = Http.Request.resource request in
          match
            ( List.assoc_opt path apps,
              Ws_handshake.check
                ~meth:(Http.Request.meth request)
                ~version:(Http.Request.version request)
                (Http.Request.headers request) )
          with
          | Some (config, f), Ok key ->
              Ws_http.websocket ~clock config connection key f ~on_end:(fun e ->
                  Eio.Stream.add endings (path, e))
          | _ -> Ws_http.respond ~status:`Bad_request "WebSocket expected"));
  port

let launch ~sw ~stdenv =
  let net = Eio.Stdenv.net stdenv in
  let clock =
    (Eio.Stdenv.clock stdenv :> float Eio.Time.clock_ty Eio.Resource.t)
  in
  let endings = Eio.Stream.create 64 in
  let port =
    serve ~sw ~net ~clock ~endings
      [
        ("/echo", (quick, echo));
        ("/heartbeat", ({ quick with heartbeat = Some 0.2 }, echo));
        ("/flood", (quick, flood clock 0.3));
        ("/racing", ({ quick with queue = 1 }, racing clock));
        ("/close-now", (quick, fun _ -> Ws_close.Restart));
      ]
  in
  (* one connection at a time: the next is accepted only once the previous
     connection's fiber has returned *)
  let single_port =
    serve ~sw ~net ~clock ~endings ~max_connections:1
      [ ("/flood-single", (quick, flood clock 0.3)) ]
  in
  ( {
      net :> [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
      clock;
      port;
      endings;
    },
    single_port )

(* ---------------------------------------------------------------- client *)

let key = sample_key

let connect ~sw env path =
  let flow =
    Eio.Net.connect ~sw env.net (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.port))
  in
  Eio.Flow.copy_string
    (String.concat "\r\n"
       [
         "GET " ^ path ^ " HTTP/1.1";
         "Host: 127.0.0.1";
         "Upgrade: websocket";
         "Connection: Upgrade";
         "Sec-WebSocket-Version: 13";
         "Sec-WebSocket-Key: " ^ key;
         "";
         "";
       ])
    flow;
  let r = Eio.Buf_read.of_flow ~max_size:(64 * 1024 * 1024) flow in
  let status = Eio.Buf_read.line r in
  let rec skip () = if Eio.Buf_read.line r <> "" then skip () in
  skip ();
  check Alcotest.string "101" "HTTP/1.1 101 Switching Protocols" status;
  (flow, r)

(* An unmasked server frame, or None at the end of input. *)
let read_frame r =
  match Eio.Buf_read.any_char r with
  | exception End_of_file -> None
  | c0 ->
      let b0 = Char.code c0 in
      let b1 = Char.code (Eio.Buf_read.any_char r) in
      if b1 land 0x80 <> 0 then Alcotest.fail "masked server frame";
      let len =
        match b1 land 0x7f with
        | 126 -> Eio.Buf_read.BE.uint16 r
        | 127 -> Int64.to_int (Eio.Buf_read.BE.uint64 r)
        | n -> n
      in
      Some (b0, Eio.Buf_read.take len r)

let send flow ~opcode payload =
  Eio.Flow.copy_string
    (client_frame ~mask:"\x0a\x0b\x0c\x0d" ~opcode payload)
    flow

let expect_close r code =
  match read_frame r with
  | Some (0x88, p) ->
      check Alcotest.int "close code" code (String.get_uint16_be p 0)
  | Some (b0, _) -> Alcotest.failf "frame %x instead of a close" b0
  | None -> Alcotest.fail "end of input instead of a close"

let expect_eof env r =
  match Eio.Time.with_timeout env.clock 2.0 (fun () -> Ok (read_frame r)) with
  | Ok None -> ()
  | Ok (Some (b0, _)) -> Alcotest.failf "frame %x instead of the end" b0
  | Error `Timeout -> Alcotest.fail "the server did not end the connection"

let expect_ending env path expected =
  let rec wait () =
    let p, e = Eio.Stream.take env.endings in
    if p = path then e else wait ()
  in
  match Eio.Time.with_timeout env.clock 3.0 (fun () -> Ok (wait ())) with
  | Ok e -> check Alcotest.bool ("ending of " ^ path) true (expected e)
  | Error `Timeout -> Alcotest.failf "%s never ended" path

(* Synthetic Eio flows let this test count the sink writes performed by
   Ws_conn.serve without a socket, process, or external service. *)
type idle_input = {
  finished : unit Eio.Promise.t;
  finish : unit Eio.Promise.u;
  mutable closed : bool;
}

module Idle_input = struct
  type t = idle_input

  let read_methods = []
  let single_read t _ =
    Eio.Promise.await t.finished;
    raise End_of_file

  let single_write _ _ = failwith "Idle_input is not a sink"
  let copy t ~src = Eio.Flow.Pi.simple_copy ~single_write t ~src

  let shutdown t _ =
    if not t.closed then (
      t.closed <- true;
      Eio.Promise.resolve t.finish ())
end

type counted_output = {
  bytes : Buffer.t;
  mutable writes : int;
  mutable largest_write : int;
}

module Counted_output = struct
  type t = counted_output

  let single_write t buffers =
    let len = Cstruct.lenv buffers in
    t.writes <- t.writes + 1;
    t.largest_write <- max t.largest_write len;
    List.iter
      (fun buffer -> Buffer.add_string t.bytes (Cstruct.to_string buffer))
      buffers;
    len

  let copy t ~src = Eio.Flow.Pi.simple_copy ~single_write t ~src
end

let run_synthetic_burst ~clock ~payload_size ~frame_count () =
  let finished, finish = Eio.Promise.create () in
  let input_state = { finished; finish; closed = false } in
  let input_ops = Eio.Flow.Pi.two_way (module Idle_input) in
  let input = Eio.Resource.T (input_state, input_ops) in
  let output_state =
    { bytes = Buffer.create 4096; writes = 0; largest_write = 0 }
  in
  let output_ops = Eio.Flow.Pi.sink (module Counted_output) in
  let output_flow = Eio.Resource.T (output_state, output_ops) in
  let frame_payload index =
    Printf.sprintf "%08d%s" index (String.make (payload_size - 8) 'x')
  in
  let frames =
    List.init frame_count (fun index -> Ws_frame.Out.binary (frame_payload index))
  in
  let frame_bytes = List.map Ws_frame.Out.bytes frames in
  let config =
    { quick with queue = 4; close_timeout = 0.05; max_message = 1024 }
  in
  let ending =
    Eio.Buf_write.with_flow output_flow @@ fun output ->
    Ws_conn.serve ~clock config
      ~input:(Eio.Buf_read.of_flow ~max_size:1024 input)
      ~output
      ~shutdown:(fun command ->
        Eio.Flow.shutdown input
          (command :> Eio.Flow.shutdown_command))
      (fun ws ->
        List.iter
          (fun frame ->
          match Ws_conn.send ws frame with
          | Ok () -> ()
          | Error _ -> Alcotest.fail "synthetic sender ended")
          frames;
        Ws_close.Policy_logout)
  in
  check Alcotest.bool "server closed after burst" true
    (match ending with Server_closed Policy_logout -> true | _ -> false);
  let close_bytes =
    Ws_frame.Out.bytes (Ws_frame.Out.close Ws_close.Policy_logout)
  in
  let expected =
    String.concat "" frame_bytes
    ^ close_bytes
  in
  check Alcotest.string "all queued frames stay ordered before close" expected
    (Buffer.contents output_state.bytes);
  (output_state, String.length (List.hd frame_bytes))

let synthetic_queue_writes clock () =
  let small, _ =
    run_synthetic_burst ~clock ~payload_size:24 ~frame_count:1000 ()
  in
  check Alcotest.bool "queued small frames reduce Eio sink writes by at least 40%"
    true (small.writes <= 600);
  let large, frame_bytes =
    run_synthetic_burst ~clock ~payload_size:(50 * 1024) ~frame_count:8 ()
  in
  check Alcotest.bool "Eio sink write stays within target plus one frame" true
    (large.largest_write <= (64 * 1024) + frame_bytes)

(* ---------------------------------------------------------------- tests *)

let test_echo_and_peer_close env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r = connect ~sw env "/echo" in
  send flow ~opcode:1 "héllo";
  (match Eio.Time.with_timeout env.clock 2.0 (fun () -> Ok (read_frame r)) with
  | Ok frame ->
      check
        Alcotest.(option (pair int string))
        "text echoed"
        (Some (0x81, "héllo"))
        frame
  | Error `Timeout -> Alcotest.fail "a lone queued frame was not flushed promptly");
  send flow ~opcode:9 "p";
  check
    Alcotest.(option (pair int string))
    "pong"
    (Some (0x8a, "p"))
    (read_frame r);
  send flow ~opcode:8 "\x0f\xa0bye";
  (* aiohttp answers a client's close with 1000, then ends the connection *)
  expect_close r 1000;
  expect_eof env r;
  expect_ending env "/echo" (function
    | Peer_closed (Status { code = 4000; _ }) -> true
    | _ -> false)

let test_violation env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r = connect ~sw env "/echo" in
  Eio.Flow.copy_string (unmasked_frame ~opcode:1 "x") flow;
  expect_close r 1002;
  (* the server shut its side after the close frame, without waiting for
     the client's close *)
  expect_eof env r;
  expect_ending env "/echo" (function
    | Violation Protocol_error -> true
    | _ -> false)

let test_too_big env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r = connect ~sw env "/echo" in
  Eio.Flow.copy_string
    (raw_header ~opcode:2 ~len64:(Int64.of_int ((1024 * 1024) + 1)) ())
    flow;
  expect_close r 1009;
  expect_eof env r

let test_server_close env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r = connect ~sw env "/close-now" in
  expect_close r 1012;
  send flow ~opcode:8 "\x03\xe8";
  expect_eof env r;
  expect_ending env "/close-now" (function
    | Server_closed Restart -> true
    | _ -> false)

let test_heartbeat env () =
  Eio.Switch.run @@ fun sw ->
  (* a client that answers stays connected past several intervals *)
  let flow, r = connect ~sw env "/heartbeat" in
  for _ = 1 to 3 do
    match read_frame r with
    | Some (0x89, p) -> send flow ~opcode:10 p
    | _ -> Alcotest.fail "expected a ping"
  done;
  send flow ~opcode:1 "still here";
  check
    Alcotest.(option (pair int string))
    "alive"
    (Some (0x81, "still here"))
    (read_frame r);
  Eio.Flow.close flow;
  expect_ending env "/heartbeat" (function Peer_gone -> true | _ -> false);
  (* a silent one gets one ping, then the connection is dropped without a
     close frame, 0.2 + 0.1 s after its last byte *)
  let _, r = connect ~sw env "/heartbeat" in
  let t0 = Eio.Time.now env.clock in
  (match read_frame r with
  | Some (0x89, "") -> ()
  | _ -> Alcotest.fail "expected a ping");
  expect_eof env r;
  let elapsed = Eio.Time.now env.clock -. t0 in
  if elapsed > 1.0 then Alcotest.failf "dropped after %.2f s" elapsed;
  expect_ending env "/heartbeat" (function No_pong -> true | _ -> false)

(* The application ends while its frames wait for a peer that reads nothing:
   the connection is dropped within the close timeout, and what the peer
   then reads is whole frames, possibly one cut short, never a frame after
   the close. *)
let test_stalled_peer env () =
  Eio.Switch.run @@ fun sw ->
  let _, r = connect ~sw env "/flood" in
  expect_ending env "/flood" (function
    | Server_closed Policy_logout -> true
    | _ -> false);
  let rec drain closes =
    match read_frame r with
    | Some (0x82, p) ->
        if closes > 0 then Alcotest.fail "data after the close frame";
        check Alcotest.int "whole data frame" (String.length big)
          (String.length p);
        drain closes
    | Some (0x88, _) -> drain (closes + 1)
    | Some (b0, _) -> Alcotest.failf "unexpected frame %x" b0
    | None -> ()
    | exception End_of_file -> () (* the last frame was cut by the drop *)
  in
  drain 0

let test_atomic_frames env () =
  Eio.Switch.run @@ fun sw ->
  let _, r = connect ~sw env "/racing" in
  Eio.Time.sleep env.clock 0.4;
  let rec read acc =
    match read_frame r with
    | Some (0x82, p) ->
        let c = p.[0] in
        if not (String.for_all (Char.equal c) p) then
          Alcotest.fail "frames interleaved";
        check Alcotest.int "length" 100_000 (String.length p);
        read (if c = 'b' then acc + 1 else acc)
    | Some (0x88, _) -> acc
    | Some (b0, _) -> Alcotest.failf "frame %x" b0
    | None -> acc
  in
  check Alcotest.int "every frame of the second sender" 20 (read 0)

(* The server side of the stalled peer: with one connection allowed, the next
   client is served, so the first connection's fiber (Buf_write.with_flow
   included) has returned although its peer never read and never closed. *)
let test_stalled_connection_ends env single_port () =
  Eio.Switch.run @@ fun sw ->
  let env = { env with port = single_port } in
  let _stalled = connect ~sw env "/flood-single" in
  expect_ending env "/flood-single" (function
    | Server_closed Policy_logout -> true
    | _ -> false);
  match
    Eio.Time.with_timeout env.clock 3.0 (fun () ->
        Ok (connect ~sw env "/flood-single"))
  with
  | Ok _ -> ()
  | Error `Timeout ->
      Alcotest.fail "the stalled connection still holds the only slot"

(* After the WebSocket, no second request is read on the connection. *)
let test_no_request_after env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r = connect ~sw env "/close-now" in
  expect_close r 1012;
  send flow ~opcode:8 "\x03\xe8";
  (try Eio.Flow.copy_string "GET /echo HTTP/1.1\r\nHost: x\r\n\r\n" flow
   with Eio.Io _ -> ());
  expect_eof env r

let run () =
  Eio_main.run @@ fun stdenv ->
  Eio.Switch.run @@ fun sw ->
  let env, single_port = launch ~sw ~stdenv in
  Alcotest.run ~and_exit:false "websocket connection"
    [
      ( "connection",
        [
          Alcotest.test_case "echo, ping and the client's close" `Quick
            (test_echo_and_peer_close env);
          Alcotest.test_case "protocol violation" `Quick (test_violation env);
          Alcotest.test_case "message too big" `Quick (test_too_big env);
          Alcotest.test_case "server closes first" `Quick
            (test_server_close env);
          Alcotest.test_case "heartbeat" `Quick (test_heartbeat env);
          Alcotest.test_case "peer that does not read" `Quick
            (test_stalled_peer env);
          Alcotest.test_case "frames stay whole" `Quick (test_atomic_frames env);
          Alcotest.test_case "stalled connection ends on the server" `Quick
            (test_stalled_connection_ends env single_port);
          Alcotest.test_case "synthetic burst batching and byte bound" `Quick
            (synthetic_queue_writes env.clock);
          Alcotest.test_case "no request after the socket" `Quick
            (test_no_request_after env);
        ] );
    ]

let () = run ()
