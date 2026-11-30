(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The spike server on 127.0.0.1, port 0, run twice: over the real Unix-socket
   transport against a PTY host double listening in a fresh temporary
   directory, and over an in-memory transport to the same double. No
   configuration directory, no real PTY host, no fixed port. *)

open Web_types

let token_text = "spike-token-0123456789abcdef0123456789"
let token = Result.get_ok (Master_token.of_string token_text)

(* Minted by sessiontoken.issue("agent-one", ...) with the same master token. *)
let agent_token =
  "ms1.agent-one.0123456789abcdef0123456789abcdef."
  ^ "a9815ef913b3f1f572203b937ffd24f810883e0cd749b4fa948206ae6866c99b"

let flood_frame = String.make 65536 'f'
let flood_frames = 4096 (* 256 MiB if nothing pushed back *)

(* ---------------------------------------------------------------- PTY host double *)

type double = {
  events : string Eio.Stream.t;  (** "eof:<name>" when the relay went away *)
  mutable flooded : int;  (** bytes the flood session managed to hand over *)
}

(* The host's side of one connection, whatever carries the frames. *)
type host_side = {
  recv : unit -> Mesh_wire.frame option;
  send : Mesh_wire.frame -> bool;
}

let double_session d h =
  let name =
    match h.recv () with
    | Some { kind = 'C'; payload } -> (
        match Yojson.Basic.from_string payload with
        | `Assoc f -> (
            match List.assoc_opt "name" f with Some (`String n) -> n | _ -> "")
        | _ -> "")
    | Some _ | None -> ""
  in
  let send kind payload = h.send { kind; payload } in
  match name with
  | "missing" -> ignore (send 'C' {|{"ok": false, "error": "no such session"}|})
  | "outcome" -> ignore (send 'C' {|{"ok": true, "outcome": "conflict"}|})
  | "silent" -> Eio.Fiber.await_cancel ()
  | _ -> (
      ignore (send 'C' {|{"ok": true}|});
      ignore (send 'D' "hello");
      match name with
      | "drop" -> ()
      | name when String.starts_with ~prefix:"flood" name ->
          let rec loop n =
            if n > 0 && send 'D' flood_frame then (
              d.flooded <- d.flooded + String.length flood_frame;
              loop (n - 1))
          in
          loop flood_frames;
          Eio.Stream.add d.events ("end:" ^ name)
      | _ ->
          let rec loop () =
            match h.recv () with
            | Some { kind = 'D'; payload = "exit" } -> ignore (send 'X' "{}")
            | Some { kind = 'D'; payload } ->
                if send 'D' ("echo:" ^ payload) then loop ()
            | Some _ -> loop ()
            | None -> Eio.Stream.add d.events ("eof:" ^ name)
          in
          loop ())

let new_double () = { events = Eio.Stream.create 256; flooded = 0 }

let serve_double_on_socket ~sw ~net d path =
  let listening = Eio.Net.listen ~sw ~backlog:16 net (`Unix path) in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Eio.Net.run_server listening
        ~on_error:(fun e ->
          Printf.eprintf "double: %s\n%!" (Printexc.to_string e))
        (fun flow _ ->
          double_session d
            {
              recv =
                (fun () ->
                  try Some (Mesh_pty_support.Mesh_pty_protocol.read_frame flow)
                  with End_of_file | Eio.Io _ -> None);
              send =
                (fun f ->
                  try
                    Eio.Flow.copy_string (Mesh_wire.encode f) flow;
                    true
                  with Eio.Io _ -> false);
            }))

(* The in-memory transport: typed frames on bounded streams (capacity 4, so a
   host that is not read from blocks), the double run on the test's switch. *)
let memory_transport ~sw d : (module Term_session.PTY) =
  (module struct
    type conn = {
      to_host : Mesh_wire.frame option Eio.Stream.t;
      from_host : Mesh_wire.frame option Eio.Stream.t;
      mutable closed : bool;
    }

    let connect ~sw:_ =
      let c =
        {
          to_host = Eio.Stream.create 4;
          from_host = Eio.Stream.create 4;
          closed = false;
        }
      in
      Eio.Fiber.fork_daemon ~sw (fun () ->
          double_session d
            {
              recv = (fun () -> Eio.Stream.take c.to_host);
              send =
                (fun f ->
                  (not c.closed)
                  &&
                  (Eio.Stream.add c.from_host (Some f);
                   not c.closed));
            };
          if not c.closed then Eio.Stream.add c.from_host None;
          `Stop_daemon);
      Ok c

    let send c f =
      if c.closed then Error `Closed
      else (
        Eio.Stream.add c.to_host (Some f);
        Ok ())

    let recv c =
      match Eio.Stream.take c.from_host with
      | Some f -> Ok f
      | None -> Error `Closed

    let close c =
      if not c.closed then (
        c.closed <- true;
        (* unblock a host stuck on a full stream, then tell it the end *)
        ignore (Eio.Stream.take_nonblocking c.from_host);
        Eio.Fiber.fork_daemon ~sw (fun () ->
            Eio.Stream.add c.to_host None;
            `Stop_daemon))
  end)

(* ---------------------------------------------------------------- hand client *)

type env = {
  net : [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  port : int;
  generation : unit -> Cookie_generation.t;
  live_sockets : unit -> int;
  close_sockets : unit -> unit;
  double : double;
}

let connect ~sw env =
  Eio.Net.connect ~sw env.net (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.port))

let read_head r =
  let status = Eio.Buf_read.line r in
  let rec headers acc =
    match Eio.Buf_read.line r with
    | "" -> List.rev acc
    | l -> (
        match String.index_opt l ':' with
        | Some i ->
            headers
              (( String.lowercase_ascii (String.sub l 0 i),
                 String.trim (String.sub l (i + 1) (String.length l - i - 1)) )
              :: acc)
        | None -> headers acc)
  in
  let code = int_of_string (String.sub status 9 3) in
  (code, headers [])

let send_head flow env meth path headers =
  let lines =
    Printf.sprintf "%s %s HTTP/1.1" meth path
    :: Printf.sprintf "Host: 127.0.0.1:%d" env.port
    :: List.map (fun (k, v) -> k ^ ": " ^ v) headers
    @ [ ""; "" ]
  in
  Eio.Flow.copy_string (String.concat "\r\n" lines) flow

let request env ?(meth = "GET") ?(headers = []) path =
  Eio.Switch.run @@ fun sw ->
  let flow = connect ~sw env in
  send_head flow env meth path
    (("Connection", "close") :: ("Content-Length", "0") :: headers);
  let result = read_head (Eio.Buf_read.of_flow ~max_size:1_000_000 flow) in
  Eio.Flow.close flow;
  result

let bearer = [ ("Authorization", "Bearer " ^ token_text) ]

let cookie g =
  [ ("Cookie", "a=b; mesh_auth=" ^ Cookie_generation.cookie_value token g) ]

(* The sample key of RFC 6455, section 1.3. *)
let client_key = Base64.encode_exn "the sample nonce"

(* RFC 6455, section 1.3: the accept value of this key *)
let accept = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="

let ws_headers =
  [
    ("Upgrade", "websocket");
    ("Connection", "Upgrade");
    ("Sec-WebSocket-Version", "13");
    ("Sec-WebSocket-Key", client_key);
  ]

let upgrade ~sw env ?(meth = "GET") ?(headers = bearer @ ws_headers) path =
  let flow = connect ~sw env in
  send_head flow env meth path headers;
  let r = Eio.Buf_read.of_flow ~max_size:(64 * 1024 * 1024) flow in
  let code, hs = read_head r in
  (flow, r, code, hs)

(* An unmasked server frame. *)
let read_server_frame r =
  let b0 = Char.code (Eio.Buf_read.any_char r) in
  let b1 = Char.code (Eio.Buf_read.any_char r) in
  let len =
    match b1 land 0x7f with
    | 126 -> Eio.Buf_read.BE.uint16 r
    | 127 -> Int64.to_int (Eio.Buf_read.BE.uint64 r)
    | n -> n
  in
  (b0 land 0x0f, Eio.Buf_read.take len r)

let close_code payload =
  if String.length payload < 2 then None
  else Some ((Char.code payload.[0] lsl 8) lor Char.code payload.[1])

let send_client flow ~opcode payload =
  Eio.Flow.copy_string
    (Ws_test_support.client_frame ~opcode ~mask:"\x01\x02\x03\x04" payload)
    flow

let expect_close r code =
  let op, payload = read_server_frame r in
  Alcotest.(check int) "close opcode" 8 op;
  Alcotest.(check (option int))
    "close code"
    (Some (Ws_close.to_int code))
    (close_code payload)

(* Events of earlier tests may still be queued: wait for this one. *)
let expect_event env event =
  let rec wait () =
    if Eio.Stream.take env.double.events <> event then wait ()
  in
  match Eio.Time.with_timeout env.clock 5.0 (fun () -> Ok (wait ())) with
  | Ok () -> ()
  | Error `Timeout -> Alcotest.fail ("no event " ^ event)

(* ---------------------------------------------------------------- pure tests *)

let test_vectors () =
  (* Computed with cookiegen.cookie_value from the same token. *)
  let g7 =
    List.fold_left
      (fun g _ -> Cookie_generation.next g)
      Cookie_generation.initial [ 1; 2; 3; 4; 5; 6; 7 ]
  in
  Alcotest.(check string)
    "generation 0"
    "a16c913f4a385b9798460d974d22170d8d04784425e638808497a6c3289f1e96"
    (Cookie_generation.cookie_value token Cookie_generation.initial);
  Alcotest.(check string)
    "generation 7"
    "68de8c7ec8dcbef919a310734baf5306ed12f80dbd6931dd38342454951b52d7"
    (Cookie_generation.cookie_value token g7);
  Alcotest.(check bool)
    "empty never matches" false
    (Master_token.matches token "")

let test_smart_constructors () =
  let ok = function Ok _ -> true | Error _ -> false in
  Alcotest.(check bool)
    "short token" false
    (ok (Master_token.of_string "short"));
  List.iter
    (fun (s, expected) ->
      Alcotest.(check bool)
        ("name " ^ s) expected
        (ok (Session_name.of_string s)))
    [
      ("a", true);
      ("A-b_9", true);
      (String.make 48 'x', true);
      ("", false);
      (String.make 49 'x', false);
      ("a.b", false);
      ("a/b", false);
      ("\xc3\xa9", false);
    ];
  Alcotest.(check bool)
    "relative socket" false
    (ok (Socket_path.of_string "run/pty.sock"));
  Alcotest.(check bool)
    "long socket" false
    (ok (Socket_path.of_string ("/" ^ String.make 107 's')));
  (* _int_param: int(value) clamped to 2..1000, the default when int() fails. *)
  List.iter
    (fun (v, expected) ->
      let g = Geometry.of_query ~rows:v ~cols:None in
      Alcotest.(check int) (Option.value v ~default:"<none>") expected g.rows)
    [
      (None, 40);
      (Some "24", 24);
      (Some " 24 ", 24);
      (Some "+24", 24);
      (Some "1", 2);
      (Some "5000", 1000);
      (Some "-3", 2);
      (Some "1_0", 10);
      (Some "0x10", 40);
      (Some "0b1", 40);
      (Some "", 40);
      (Some "a", 40);
      (Some "_1", 40);
      (Some "1_", 40);
      (Some "1__0", 40);
      (Some "-1__0", 40);
      (Some "99999999999999999999999", 1000);
      (Some "-99999999999999999999999", 2);
    ]

(* ---------------------------------------------------------------- server tests *)

let test_http_auth env () =
  let code, _ = request env "/login" in
  Alcotest.(check int) "public login" 200 code;
  let code, hs = request env "/" in
  Alcotest.(check int) "page without credential" 302 code;
  Alcotest.(check (option string))
    "to login" (Some "/login")
    (List.assoc_opt "location" hs);
  let code, _ = request env "/api/ping" in
  Alcotest.(check int) "api without credential" 401 code;
  let code, _ = request env "/api/nothing" in
  Alcotest.(check int) "unknown api route without credential" 401 code;
  let code, _ = request env ~headers:bearer "/api/nothing" in
  Alcotest.(check int) "unknown route" 404 code;
  let code, _ =
    request env ~headers:[ ("Authorization", "Bearer wrong") ] "/api/ping"
  in
  Alcotest.(check int) "wrong bearer" 401 code;
  let code, _ = request env ~meth:"HEAD" ~headers:bearer "/api/ping" in
  Alcotest.(check int) "HEAD authorised as GET" 200 code;
  let g = env.generation () in
  let code, _ = request env ~headers:(cookie g) "/api/ping" in
  Alcotest.(check int) "cookie of this generation" 200 code;
  let code, _ =
    request env ~headers:(cookie (Cookie_generation.next g)) "/api/ping"
  in
  Alcotest.(check int) "cookie of another generation" 401 code;
  let code, _ =
    request env
      ~headers:(("Authorization", "MeshSession " ^ agent_token) :: cookie g)
      "/api/ping"
  in
  Alcotest.(check int) "a session token is judged alone" 401 code;
  let code, _ =
    request env ~meth:"POST"
      ~headers:(("Origin", "http://evil.example") :: bearer)
      "/api/logout-all"
  in
  Alcotest.(check int) "foreign origin on a POST" 403 code;
  Alcotest.(check int)
    "generation unchanged"
    (Cookie_generation.to_int g)
    (Cookie_generation.to_int (env.generation ()))

let test_agent_route env () =
  let code, _ = request env ~headers:bearer "/api/agent/@self" in
  Alcotest.(check int) "owner credential refused on an agent route" 401 code;
  let code, _ =
    request env
      ~headers:[ ("Authorization", "MeshSession " ^ agent_token ^ "0") ]
      "/api/agent/@self"
  in
  Alcotest.(check int) "forged session token" 401 code;
  let code, _ =
    request env
      ~headers:[ ("Authorization", "MeshSession " ^ agent_token) ]
      "/api/agent/@self"
  in
  Alcotest.(check int) "session token" 200 code

let test_ws_refusals env () =
  Eio.Switch.run @@ fun sw ->
  let status ?headers path =
    let flow, _, code, _ = upgrade ~sw env ?headers path in
    Eio.Flow.close flow;
    code
  in
  Alcotest.(check int) "no credential" 401 (status ~headers:ws_headers "/ws/a");
  Alcotest.(check int)
    "foreign origin" 403
    (status
       ~headers:((("Origin", "http://evil.example") :: bearer) @ ws_headers)
       "/ws/a");
  Alcotest.(check int) "invalid name" 403 (status "/ws/a.b");
  Alcotest.(check int) "not an upgrade" 400 (status ~headers:bearer "/ws/a");
  (let flow, _, code, _ = upgrade ~sw env ~meth:"HEAD" "/ws/missing" in
   Eio.Flow.close flow;
   (* 400, not the 404 an attachment attempt would give. *)
   Alcotest.(check int) "HEAD is not an upgrade" 400 code);
  Alcotest.(check int) "attach refused" 404 (status "/ws/missing");
  Alcotest.(check int) "reply with an outcome" 404 (status "/ws/outcome");
  Alcotest.(check int) "host never answers" 404 (status "/ws/silent")

let test_ws_relay_and_client_close env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r, code, hs = upgrade ~sw env "/ws/alpha" in
  Alcotest.(check int) "101" 101 code;
  Alcotest.(check (option string))
    "accept" (Some accept)
    (List.assoc_opt "sec-websocket-accept" hs);
  Alcotest.(check (pair int string)) "replay" (2, "hello") (read_server_frame r);
  send_client flow ~opcode:2 "ls\r";
  Alcotest.(check (pair int string))
    "echo" (2, "echo:ls\r") (read_server_frame r);
  Alcotest.(check int) "registered" 1 (env.live_sockets ());
  send_client flow ~opcode:9 "p";
  Alcotest.(check (pair int string)) "pong" (10, "p") (read_server_frame r);
  send_client flow ~opcode:8 "\x03\xe8";
  expect_close r Normal;
  expect_event env "eof:alpha";
  Alcotest.(check int) "unregistered" 0 (env.live_sockets ())

let test_ws_client_vanishes env () =
  ( Eio.Switch.run @@ fun sw ->
    let flow, r, _, _ = upgrade ~sw env "/ws/beta" in
    ignore (read_server_frame r);
    Eio.Flow.close flow );
  expect_event env "eof:beta"

let test_ws_host_ends env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r, _, _ = upgrade ~sw env "/ws/gamma" in
  ignore (read_server_frame r);
  send_client flow ~opcode:2 "exit";
  expect_close r Normal;
  let _, r, _, _ = upgrade ~sw env "/ws/drop" in
  ignore (read_server_frame r);
  expect_close r Normal

let test_ws_protocol_errors env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r, _, _ = upgrade ~sw env "/ws/delta" in
  ignore (read_server_frame r);
  Eio.Flow.copy_string
    (Ws_test_support.unmasked_frame ~opcode:2 "unmasked")
    flow;
  expect_close r Protocol_error;
  let flow, r, _, _ = upgrade ~sw env "/ws/epsilon" in
  ignore (read_server_frame r);
  (* Declares 5 MiB and sends none of it: refused on the header alone. *)
  let b = Buffer.create 14 in
  Buffer.add_char b '\x82';
  Buffer.add_char b '\xff';
  Buffer.add_int64_be b (Int64.of_int (5 * 1024 * 1024));
  Buffer.add_string b "\x00\x00\x00\x00";
  Eio.Flow.copy_string (Buffer.contents b) flow;
  (match
     Eio.Time.with_timeout env.clock 5.0 (fun () ->
         Ok (expect_close r Message_too_big))
   with
  | Ok () -> ()
  | Error `Timeout ->
      Alcotest.fail "the oversized frame header was not refused on its own");
  let flow, r, _, _ = upgrade ~sw env "/ws/zeta" in
  ignore (read_server_frame r);
  send_client flow ~opcode:1 "\xff\xfe";
  expect_close r Invalid_payload

let test_backpressure env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r, code, _ = upgrade ~sw env "/ws/flood" in
  Alcotest.(check int) "101" 101 code;
  ignore (read_server_frame r);
  (* Read nothing more for a second: the host must be held back by the socket
     buffers, not buffered without bound by the relay. *)
  let before = env.double.flooded in
  Eio.Time.sleep env.clock 1.0;
  let stalled = env.double.flooded - before in
  if stalled >= 32 * 1024 * 1024 then
    Alcotest.failf "relay buffered %d bytes for a stalled reader" stalled;
  for _ = 1 to 64 do
    ignore (read_server_frame r)
  done;
  Eio.Time.sleep env.clock 0.2;
  if env.double.flooded - before <= stalled then
    Alcotest.fail "reading did not resume the host";
  Eio.Flow.close flow

let test_logout_all env () =
  Eio.Switch.run @@ fun sw ->
  let g = env.generation () in
  let _, r, code, _ =
    upgrade ~sw env ~headers:(cookie g @ ws_headers) "/ws/eta"
  in
  Alcotest.(check int) "cookie upgrade" 101 code;
  ignore (read_server_frame r);
  let code, _ = request env ~meth:"POST" ~headers:bearer "/api/logout-all" in
  Alcotest.(check int) "logout-all" 200 code;
  expect_close r Policy_logout;
  let code, _ = request env ~headers:(cookie g) "/api/ping" in
  Alcotest.(check int) "old cookie refused" 401 code;
  Alcotest.(check int) "unregistered" 0 (env.live_sockets ())

(* Logout-all while the relay is blocked writing to a client that does not
   read: the socket must still be revoked, the connection end and the PTY
   attachment be released (the host's writes stop). No close frame can follow
   a half-written frame, so the client sees the end of the stream. *)
let test_logout_while_blocked env () =
  Eio.Switch.run @@ fun sw ->
  let flow, r, code, _ = upgrade ~sw env "/ws/flood-revoked" in
  Alcotest.(check int) "101" 101 code;
  ignore (read_server_frame r);
  Eio.Time.sleep env.clock 0.3;
  let code, _ = request env ~meth:"POST" ~headers:bearer "/api/logout-all" in
  Alcotest.(check int) "logout-all" 200 code;
  Alcotest.(check int) "unregistered" 0 (env.live_sockets ());
  expect_event env "end:flood-revoked";
  (* Raw bytes until the end of the stream or a reset: a frame-parser failure
     is not proof that the connection ended, and a partial last frame is fine. *)
  let rec drain () =
    match Eio.Buf_read.at_end_of_input r with
    | true -> ()
    | false ->
        Eio.Buf_read.consume r (Eio.Buf_read.buffered_bytes r);
        drain ()
    | exception Eio.Io (Eio.Net.E (Eio.Net.Connection_reset _), _) -> ()
  in
  match Eio.Time.with_timeout env.clock 5.0 (fun () -> Ok (drain ())) with
  | Ok () -> ()
  | Error `Timeout -> Alcotest.fail "the revoked connection did not end"

(* The server stops: live sockets close with 1012, which the interface reads
   as a restart. *)
let test_restart env () =
  Eio.Switch.run @@ fun sw ->
  let _, r, code, _ = upgrade ~sw env "/ws/iota" in
  Alcotest.(check int) "101" 101 code;
  ignore (read_server_frame r);
  env.close_sockets ();
  expect_close r Restart;
  Alcotest.(check int) "unregistered" 0 (env.live_sockets ())

(* An independent client: Node's WebSocket (undici), when node is on PATH and
   provides it (Node 22 does; older ones need a flag). *)
let node_has_websocket _env proc node =
  match
    Eio.Process.parse_out proc Eio.Buf_read.take_all
      [ node; "-e"; "console.log(typeof WebSocket)" ]
  with
  | out -> String.trim out = "function"
  | exception _ -> false

let test_node_interop env proc () =
  let node =
    String.split_on_char ':' (Option.value (Sys.getenv_opt "PATH") ~default:"")
    |> List.map (fun d -> Filename.concat d "node")
    |> List.find_opt Sys.file_exists
  in
  match node with
  | None -> print_endline "node not found: interop check skipped"
  | Some node when not (node_has_websocket env proc node) ->
      print_endline "node has no WebSocket: interop check skipped"
  | Some node ->
      let script =
        {|const [port, token] = process.argv.slice(1);
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/theta`, {headers: {Authorization: `Bearer ${token}`}});
ws.binaryType = "arraybuffer";
const got = [];
const timer = setTimeout(() => { console.log("timeout " + JSON.stringify(got)); process.exit(1); }, 5000);
ws.onmessage = (e) => {
  got.push(Buffer.from(e.data).toString());
  if (got.length === 1) ws.send(new TextEncoder().encode("node"));
  else ws.close(1000);
};
ws.onclose = (e) => { clearTimeout(timer); console.log(JSON.stringify({code: e.code, got})); };
ws.onerror = () => {};|}
      in
      let out =
        Eio.Process.parse_out proc Eio.Buf_read.take_all
          [ node; "-e"; script; string_of_int env.port; token_text ]
      in
      Alcotest.(check string)
        "node saw the relay" {|{"code":1000,"got":["hello","echo:node"]}|}
        (String.trim out);
      expect_event env "eof:theta"

let server_tests label env proc =
  ( "server over " ^ label,
    [
      Alcotest.test_case "http credentials and origin" `Quick
        (test_http_auth env);
      Alcotest.test_case "agent route" `Quick (test_agent_route env);
      Alcotest.test_case "refusals before the upgrade" `Quick
        (test_ws_refusals env);
      Alcotest.test_case "relay and client close" `Quick
        (test_ws_relay_and_client_close env);
      Alcotest.test_case "client disappears" `Quick
        (test_ws_client_vanishes env);
      Alcotest.test_case "host ends the session" `Quick (test_ws_host_ends env);
      Alcotest.test_case "protocol violations" `Quick
        (test_ws_protocol_errors env);
      Alcotest.test_case "backpressure" `Quick (test_backpressure env);
      Alcotest.test_case "node interop" `Quick (test_node_interop env proc);
      Alcotest.test_case "logout-all revokes" `Quick (test_logout_all env);
      Alcotest.test_case "server stop closes with 1012" `Quick
        (test_restart env);
      Alcotest.test_case "logout-all while blocked" `Quick
        (test_logout_while_blocked env);
    ] )

let launch ~sw ~stdenv (module P : Term_session.PTY) double =
  let module Server = Web_spike.Make (P) in
  let net = Eio.Stdenv.net stdenv in
  let server =
    Server.create ~clock:(Eio.Stdenv.clock stdenv) ~attach_timeout:0.5
      ~ws_config:{ Ws_conn.default_config with close_timeout = 1.0 }
      ~token ()
  in
  let listening =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:16 net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, 0))
  in
  let port =
    match Eio.Net.listening_addr listening with
    | `Tcp (_, p) -> p
    | `Unix _ -> assert false
  in
  Eio.Fiber.fork_daemon ~sw (fun () -> Server.serve server listening);
  {
    net :> [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
    clock = (Eio.Stdenv.clock stdenv :> float Eio.Time.clock_ty Eio.Resource.t);
    port;
    generation = (fun () -> Server.generation server);
    live_sockets = (fun () -> Server.live_sockets server);
    close_sockets = (fun () -> Server.close_sockets server);
    double;
  }

let run dir =
  Eio_main.run @@ fun stdenv ->
  Eio.Switch.run @@ fun sw ->
  let net = Eio.Stdenv.net stdenv in
  let path = Filename.concat dir "pty.sock" in
  let socket_double = new_double () and memory_double = new_double () in
  serve_double_on_socket ~sw ~net socket_double path;
  let socket_path = Result.get_ok (Socket_path.of_string path) in
  let over_socket =
    Term_session.unix_pty ~net (Socket_path.to_string socket_path)
  in
  let in_memory = memory_transport ~sw memory_double in
  let socket_env = launch ~sw ~stdenv over_socket socket_double in
  let memory_env = launch ~sw ~stdenv in_memory memory_double in
  let proc = Eio.Stdenv.process_mgr stdenv in
  Alcotest.run ~and_exit:false "web_spike"
    [
      ( "types",
        [
          Alcotest.test_case "cookie, token and accept vectors" `Quick
            test_vectors;
          Alcotest.test_case "smart constructors" `Quick test_smart_constructors;
        ] );
      server_tests "the Unix socket" socket_env proc;
      server_tests "the in-memory double" memory_env proc;
    ]
(* the servers and doubles are daemons: leaving the switch cancels them, and
   Eio removes the listening socket's file *)

let () =
  let dir = Filename.temp_dir "web-spike" "" in
  Fun.protect
    ~finally:(fun () -> try Unix.rmdir dir with Unix.Unix_error _ -> ())
    (fun () -> run dir)
