(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Ws_http.run over raw loopback sockets: request framing (a body the handler
   does not read is never parsed as a request), the bounds of the request
   head, and the timeouts of a connection that sends nothing or too slowly.
   The expected results are aiohttp 3.14's on the same bytes (the Python
   server: web.run_app, client_max_size 1 MiB), except where the comments say
   the OCaml server is stricter. *)

let check = Alcotest.check

type env = {
  net : [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  port : int;  (** the default limits, but [max_drain] *)
  short_port : int;  (** short timeouts *)
  capped_port : int;  (** short timeouts, one connection at a time *)
}

(* The handler never reads the body, like the web server's handlers. *)
let handler _connection _conn request _body =
  Ws_http.respond ~status:`OK ("path=" ^ Http.Request.resource request ^ "\n")

let max_drain = 64 * 1024
let generous = { Ws_http.default_limits with max_drain }

let short =
  {
    generous with
    head_timeout = 0.6;
    keep_alive_timeout = 0.6;
    linger_timeout = 0.6;
  }

let serve ~sw ~net ~clock limits =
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
      Ws_http.run ~clock ~limits socket
        ~on_error:(fun e ->
          Printf.eprintf "server: %s\n%!" (Printexc.to_string e))
        handler);
  port

(* ---------------------------------------------------------------- client *)

type outcome = {
  statuses : int list;
  paths : string list;
  ended : bool;  (** the server ended the connection *)
}

let pp_outcome ppf o =
  Format.fprintf ppf "statuses [%s] paths [%s]%s"
    (String.concat "; " (List.map string_of_int o.statuses))
    (String.concat "; " o.paths)
    (if o.ended then " then end" else " still open")

let outcome = Alcotest.testable pp_outcome ( = )

(* Every occurrence of [prefix] followed by a token. *)
let scan out prefix stop =
  let n = String.length out and p = String.length prefix in
  let rec go i acc =
    if i + p > n then List.rev acc
    else if String.sub out i p = prefix then (
      let j = ref (i + p) in
      while !j < n && not (stop out.[!j]) do
        incr j
      done;
      go !j (String.sub out (i + p) (!j - i - p) :: acc))
    else go (i + 1) acc
  in
  go 0 []

let parse out ended =
  {
    statuses =
      scan out "HTTP/1.1 " (fun c -> c = ' ' || c = '\r')
      |> List.filter_map int_of_string_opt;
    paths = scan out "path=" (fun c -> c = '\n');
    ended;
  }

(* Everything the server writes until it ends the connection or stays
   silent for [quiet] seconds. *)
let read_all env flow ~quiet =
  let buf = Buffer.create 1024 and chunk = Cstruct.create 65536 in
  let rec loop () =
    match
      Eio.Time.with_timeout env.clock quiet (fun () ->
          Ok (Eio.Flow.single_read flow chunk))
    with
    | Ok n ->
        Buffer.add_string buf (Cstruct.to_string ~len:n chunk);
        loop ()
    | Error `Timeout -> false
    | exception End_of_file -> true
    | exception Eio.Io (Eio.Net.E (Connection_reset _), _) -> true
  in
  let ended = loop () in
  parse (Buffer.contents buf) ended

let exchange ?(port = fun env -> env.port) ?(quiet = 0.3) env bytes =
  Eio.Switch.run @@ fun sw ->
  let flow =
    Eio.Net.connect ~sw env.net (`Tcp (Eio.Net.Ipaddr.V4.loopback, port env))
  in
  (* a server that refused early may have closed before all is sent *)
  (try Eio.Flow.copy_string bytes flow with Eio.Io _ -> ());
  read_all env flow ~quiet

let on_short env = env.short_port

let served paths =
  { statuses = List.map (fun _ -> 200) paths; paths; ended = false }

let refused = { statuses = [ 400 ]; paths = []; ended = true }
let second = "GET /second HTTP/1.1\r\nHost: x\r\n\r\n"
let third = "GET /third HTTP/1.1\r\nHost: x\r\n\r\n"

let post headers body =
  "POST /first HTTP/1.1\r\nHost: x\r\n" ^ String.concat "" headers ^ "\r\n"
  ^ body

let chunked = "Transfer-Encoding: chunked\r\n"

(* ---------------------------------------------------------------- framing *)

(* A body the handler does not read is skipped: the request it contains is
   never served, and the request after it is. *)
let test_unread_body env () =
  check outcome "Content-Length"
    (served [ "/first"; "/third" ])
    (exchange env
       (post
          [ Printf.sprintf "Content-Length: %d\r\n" (String.length second) ]
          second
       ^ third));
  check outcome "chunked"
    (served [ "/first"; "/third" ])
    (exchange env
       (post [ chunked ]
          (Printf.sprintf "%x\r\n%s\r\n0\r\n\r\n" (String.length second) second)
       ^ third));
  check outcome "GET with a body"
    (served [ "/first"; "/third" ])
    (exchange env
       (Printf.sprintf
          "GET /first HTTP/1.1\r\nHost: x\r\nContent-Length: %d\r\n\r\n%s"
          (String.length second) second
       ^ third))

(* Framings aiohttp accepts. *)
let accepted =
  [
    ("chunk extension", post [ chunked ] "2;a=b\r\nab\r\n0\r\n\r\n");
    ("trailer", post [ chunked ] "2\r\nab\r\n0\r\nX-T: v\r\n\r\n");
    ("upper-case hex", post [ chunked ] "A\r\n0123456789\r\n0\r\n\r\n");
    ( "coding before chunked",
      post [ "Transfer-Encoding: gzip, chunked\r\n" ] "0\r\n\r\n" );
    ("Chunked", post [ "Transfer-Encoding: Chunked\r\n" ] "0\r\n\r\n");
    ("Content-Length 0", post [ "Content-Length: 0\r\n" ] "");
    ("leading zero", post [ "Content-Length: 02\r\n" ] "ab");
    ( "19 digits, leading zeros",
      post [ "Content-Length: 0000000000000000002\r\n" ] "ab" );
    ("blanks around the length", post [ "Content-Length:  2 \r\n" ] "ab");
  ]

let test_accepted env () =
  List.iter
    (fun (label, bytes) ->
      check outcome label
        (served [ "/first"; "/third" ])
        (exchange env (bytes ^ third)))
    accepted;
  (* RFC 9112, section 2.2, as aiohttp: empty lines before a request *)
  check outcome "empty lines before the request line" (served [ "/third" ])
    (exchange env ("\r\n\r\n" ^ third))

(* Framings aiohttp answers with 400 and the end of the connection: the
   request after them is never read. *)
let refusals =
  [
    ( "Transfer-Encoding and Content-Length",
      post [ "Content-Length: 5\r\n"; chunked ] "0\r\n\r\n" );
    ( "Content-Length then Transfer-Encoding",
      post [ chunked; "Content-Length: 5\r\n" ] "0\r\n\r\n" );
    ( "two Content-Length",
      post [ "Content-Length: 1\r\n"; "Content-Length: 2\r\n" ] "ab" );
    ( "two equal Content-Length",
      post [ "Content-Length: 2\r\n"; "Content-Length: 2\r\n" ] "ab" );
    ("Content-Length list", post [ "Content-Length: 2, 2\r\n" ] "ab");
    ("signed Content-Length", post [ "Content-Length: +2\r\n" ] "ab");
    ("negative Content-Length", post [ "Content-Length: -2\r\n" ] "ab");
    ("empty Content-Length", post [ "Content-Length: \r\n" ] "");
    ( "huge Content-Length",
      post [ "Content-Length: 99999999999999999999999\r\n" ] "ab" );
    ("coding without chunked", post [ "Transfer-Encoding: gzip\r\n" ] "");
    ( "chunked not last",
      post [ "Transfer-Encoding: chunked, gzip\r\n" ] "0\r\n\r\n" );
    ("chunked twice", post [ chunked; chunked ] "0\r\n\r\n");
    ( "chunked twice in a list",
      post [ "Transfer-Encoding: chunked, chunked\r\n" ] "0\r\n\r\n" );
    ("bare LF in the head", "GET /lf HTTP/1.1\nHost: x\n\n");
    ( "obsolete line folding",
      "GET /f HTTP/1.1\r\nHost: x\r\nX-A: a\r\n b\r\n\r\n" );
    ("header without colon", "GET /c HTTP/1.1\r\nHost: x\r\nX-A\r\n\r\n");
    ("blank before colon", "GET /c HTTP/1.1\r\nHost: x\r\nX-A : b\r\n\r\n");
    ("two Host", "GET /h HTTP/1.1\r\nHost: x\r\nHost: y\r\n\r\n");
    ("no Host in HTTP/1.1", "GET /h HTTP/1.1\r\n\r\n");
  ]

let test_refused env () =
  List.iter
    (fun (label, bytes) ->
      check outcome label refused (exchange env (bytes ^ third)))
    refusals

(* A malformed chunked body: aiohttp answers 400 when its parser meets the
   error before the request is dispatched; here the head is valid, so the
   handler has answered when the body is skipped and found malformed. In
   both, the connection ends and the request after it is never served. *)
let body_refusals =
  [
    ("chunk size not hex", post [ chunked ] "zz\r\n");
    ("chunk size 0x", post [ chunked ] "0x2\r\nab\r\n0\r\n\r\n");
    ("negative chunk size", post [ chunked ] "-2\r\nab\r\n0\r\n\r\n");
    ("blank after chunk size", post [ chunked ] "2 \r\nab\r\n0\r\n\r\n");
    ("chunk without CRLF", post [ chunked ] "2\r\nabXY\r\n0\r\n\r\n");
    ("bare LF after chunk size", post [ chunked ] "2\nab\r\n0\r\n\r\n");
    ("bare LF in a trailer", post [ chunked ] "2\r\nab\r\n0\r\nX-T: v\n\r\n");
  ]

let test_body_refused env () =
  List.iter
    (fun (label, bytes) ->
      check outcome label
        { (served [ "/first" ]) with ended = true }
        (exchange env (bytes ^ third)))
    body_refusals

(* ---------------------------------------------------------------- bounds *)

let headers n =
  String.concat "" (List.init n (fun i -> Printf.sprintf "X-%d: v\r\n" i))

let get ?(target = "/h") extra =
  "GET " ^ target ^ " HTTP/1.1\r\nHost: x\r\n" ^ extra ^ "\r\n"

(* aiohttp: 128 header lines (Host included), a target and a header value of
   8190 bytes. Header names are bounded at 1024 bytes (stricter: aiohttp's
   bound for a name is about 8190). *)
let test_head_bounds env () =
  check outcome "127 headers and Host" (served [ "/h" ])
    (exchange env (get (headers 127)));
  check outcome "128 headers and Host" refused
    (exchange env (get (headers 128) ^ third));
  check outcome "6000 headers" refused
    (exchange env (get (headers 6000) ^ third));
  let target n = "/" ^ String.make (n - 1) 'a' in
  check outcome "target of 8190 bytes"
    (served [ target 8190 ])
    (exchange env (get ~target:(target 8190) ""));
  check outcome "target of 8191 bytes" refused
    (exchange env (get ~target:(target 8191) "" ^ third));
  check outcome "value of 8190 bytes" (served [ "/h" ])
    (exchange env (get ("X-A: " ^ String.make 8190 'a' ^ "\r\n")));
  check outcome "value of 8191 bytes" refused
    (exchange env (get ("X-A: " ^ String.make 8191 'a' ^ "\r\n") ^ third));
  check outcome "name of 1024 bytes" (served [ "/h" ])
    (exchange env (get (String.make 1024 'X' ^ ": v\r\n")));
  check outcome "name of 1025 bytes" refused
    (exchange env (get (String.make 1025 'X' ^ ": v\r\n") ^ third));
  (* a large head within the bounds: 120 values of 8000 bytes *)
  check outcome "120 values of 8000 bytes" (served [ "/h" ])
    (exchange env
       (get
          (String.concat ""
             (List.init 120 (fun i ->
                  Printf.sprintf "X-%d: %s\r\n" i (String.make 8000 'a'))))))

(* ---------------------------------------------------------------- timeouts *)

let elapsed env f =
  let t0 = Eio.Time.now env.clock in
  let r = f () in
  (r, Eio.Time.now env.clock -. t0)

let expect_ended_within env label limit (o, dt) =
  check Alcotest.bool (label ^ ": ended") true o.ended;
  if dt > limit then Alcotest.failf "%s: ended after %.1f s" label dt

(* aiohttp keeps both open (more than 20 s measured); the OCaml server ends
   them after head_timeout (stricter). *)
let test_head_timeout env () =
  expect_ended_within env "nothing sent" 2.0
    (elapsed env (fun () -> exchange env ~port:on_short "" ~quiet:3.0));
  expect_ended_within env "request line only" 2.0
    (elapsed env (fun () ->
         exchange env ~port:on_short "GET / HTTP/1.1\r\n" ~quiet:3.0))

(* One header byte every 0.2 s: the head's deadline does not move. *)
let test_slow_head env () =
  let o, dt =
    elapsed env (fun () ->
        Eio.Switch.run @@ fun sw ->
        let flow =
          Eio.Net.connect ~sw env.net
            (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.short_port))
        in
        Eio.Flow.copy_string "GET / HTTP/1.1\r\n" flow;
        let rec drip n =
          if n = 0 then ()
          else
            match Eio.Flow.copy_string "X" flow with
            | () ->
                Eio.Time.sleep env.clock 0.2;
                drip (n - 1)
            | exception Eio.Io _ -> ()
        in
        drip 15;
        read_all env flow ~quiet:3.0)
  in
  (* 3 s of drip: a deadline per read would end it after the drip *)
  expect_ended_within env "slow head" 1.5 (o, dt);
  check Alcotest.(list int) "no response" [] o.statuses

(* aiohttp ends an idle keep-alive connection after keepalive_timeout (75 s
   in run_app). *)
let test_keep_alive_timeout env () =
  let o, dt =
    elapsed env (fun () -> exchange env ~port:on_short (get "") ~quiet:3.0)
  in
  expect_ended_within env "idle after a response" 2.0 (o, dt);
  check Alcotest.(list string) "served" [ "/h" ] o.paths

(* An unread body of max_drain bytes is skipped; one more byte and the
   connection ends after the answer instead (aiohttp reads any size for up to
   10 s). *)
let test_drain_bound env () =
  let body n =
    post [ Printf.sprintf "Content-Length: %d\r\n" n ] (String.make n 'a')
    ^ third
  in
  check outcome "max_drain bytes"
    (served [ "/first"; "/third" ])
    (exchange env (body max_drain));
  check outcome "max_drain + 1 bytes"
    { (served [ "/first" ]) with ended = true }
    (exchange env ~quiet:3.0 (body (max_drain + 1)))

(* A body that does not come: answered, then ended after linger_timeout. *)
let test_drain_timeout env () =
  let o, dt =
    elapsed env (fun () ->
        exchange env ~port:on_short ~quiet:3.0
          (post [ "Content-Length: 10\r\n" ] "ab"))
  in
  expect_ended_within env "body never completed" 2.5 (o, dt);
  check Alcotest.(list string) "served" [ "/first" ] o.paths

(* With max_connections = 1, a second connection waits for the first. *)
let test_connection_cap env () =
  Eio.Switch.run @@ fun sw ->
  let connect () =
    Eio.Net.connect ~sw env.net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.capped_port))
  in
  let first = connect () in
  let second = connect () in
  Eio.Flow.copy_string (get "") second;
  check outcome "second waits"
    { statuses = []; paths = []; ended = false }
    (read_all env second ~quiet:0.3);
  Eio.Flow.close first;
  check
    Alcotest.(list string)
    "second served" [ "/h" ] (read_all env second ~quiet:1.0).paths

let test_default_limits () =
  let d = Ws_http.default_limits in
  check Alcotest.int "max_connections" 256 d.max_connections;
  check Alcotest.int "max_headers" 128 d.max_headers;
  check Alcotest.int "max_field" 8190 d.max_field;
  check Alcotest.(float 0.) "keep_alive_timeout" 75. d.keep_alive_timeout;
  check Alcotest.(float 0.) "linger_timeout" 10. d.linger_timeout

let () =
  Eio_main.run @@ fun stdenv ->
  Eio.Switch.run @@ fun sw ->
  let net =
    (Eio.Stdenv.net stdenv :> [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t)
  in
  let clock =
    (Eio.Stdenv.clock stdenv :> float Eio.Time.clock_ty Eio.Resource.t)
  in
  let port = serve ~sw ~net ~clock generous in
  let short_port = serve ~sw ~net ~clock short in
  let capped_port = serve ~sw ~net ~clock { short with max_connections = 1 } in
  let env = { net; clock; port; short_port; capped_port } in
  let case name f = Alcotest.test_case name `Quick (f env) in
  Alcotest.run "ws_http"
    [
      ( "framing",
        [
          case "unread body skipped" test_unread_body;
          case "accepted framings" test_accepted;
          case "refused framings" test_refused;
          case "malformed chunked bodies" test_body_refused;
        ] );
      ("head", [ case "bounds" test_head_bounds ]);
      ( "timeouts",
        [
          case "head" test_head_timeout;
          case "slow head" test_slow_head;
          case "keep-alive" test_keep_alive_timeout;
          case "drain bound" test_drain_bound;
          case "drain timeout" test_drain_timeout;
          case "connection cap" test_connection_cap;
          Alcotest.test_case "default limits" `Quick test_default_limits;
        ] );
    ]
