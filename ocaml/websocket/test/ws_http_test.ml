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
  slow_body_port : int;  (** short timeouts, but a body_timeout of 2 s *)
  streamed_port : int;
      (** short timeouts; [/stream...] bodies streamed, at most [stream_max] *)
  pool_port : int;  (** three places, one reserved *)
  peer_port : int;  (** every connection one peer, two unproven at most *)
  sw : Eio.Switch.t;
}

module Body_api = Ws_http.Body

(* The paths the handler was called for, latest first. *)
let invoked = ref []

let starts_with prefix s =
  String.length s >= String.length prefix
  && String.sub s 0 (String.length prefix) = prefix

let stream_max = 4096

(* [/stream...] relays the body as [Reverse_proxy] does: piece by piece, then
   a response that counts it; 413 or 400 (then the end) on its errors.
   [/streamearly] answers before reading anything. *)
let stream_handler path body : Ws_http.response_action =
  if starts_with "/streamearly" path then
    Ws_http.respond ~status:`OK ("path=" ^ path ^ "\n")
  else
    `Stream
      (fun _input output ->
        let buf = Cstruct.create 1000 in
        let write status text =
          Eio.Buf_write.string output
            (Printf.sprintf "HTTP/1.1 %d X\r\nContent-Length: %d\r\n\r\n%s"
               status (String.length text) text)
        in
        let reuse = starts_with "/streamreuse" path in
        if starts_with "/streampieceread" path then (
          (* a piece, then the whole body: not kept, so [`Incomplete] *)
          ignore (Body_api.read_piece body buf);
          (match Body_api.read body with
          | Error `Incomplete -> write 200 ("path=" ^ path ^ " incomplete\n")
          | Ok s ->
              write 200
                (Printf.sprintf "path=%s len=%d\n" path (String.length s))
          | Error (`Too_large | `Malformed) -> write 500 "");
          `Close)
        else
          let rec loop total =
            match Body_api.read_piece body buf with
            | Ok 0 ->
                write 200 (Printf.sprintf "path=%s len=%d\n" path total);
                `Reusable
            | Ok n -> loop (total + n)
            | Error _ when reuse ->
                (* a handler that would go on after a broken body *)
                write 200 ("path=" ^ path ^ " error\n");
                `Reusable
            | Error `Too_large ->
                write 413 "";
                `Close
            | Error `Malformed ->
                write 400 "";
                `Close
            | Error `Incomplete -> `Close
          in
          loop 0)

(* An upgrade that echoes the first 5 bytes after the 101. *)
let expert_handler () : Ws_http.response_action =
  `Expert
    ( Http.Response.make ~status:`Switching_protocols (),
      fun input output ->
        Eio.Buf_write.string output (Eio.Buf_read.take 5 input);
        Eio.Buf_write.flush output )

(* The [/upgrade] connections the server handed to the handler's function. *)
let upgraded = ref []

(* [/read...] reads the body; [/drop...] drops its connection; [/upgrade]
   answers with a 101 and takes the connection; [/te], [/nocontent],
   [/notmodified] and [/close...] set a header or the status of their
   response; [/expert...] answers with a 101 that echoes 5 bytes;
   [/stream...] is [stream_handler]; any other path ignores the body, like
   most of the web server's handlers. *)
let handler connection _conn request body =
  let path = Http.Request.resource request in
  invoked := path :: !invoked;
  let with_header name value =
    Ws_http.respond
      ~headers:(Http.Header.of_list [ (name, value) ])
      ~status:`OK
      ("path=" ^ path ^ "\n")
  in
  if starts_with "/promote" path then (
    Ws_http.Connection.promote connection;
    Ws_http.respond ~status:`OK ("path=" ^ path ^ "\n"))
  else if starts_with "/value" path then
    Ws_http.respond ~status:`OK
      (Printf.sprintf "path=%s v=[%s]\n" path
         (String.concat "|"
            (Http.Header.get_multi (Http.Request.headers request) "x-v")))
  else if starts_with "/expert" path then expert_handler ()
  else if starts_with "/stream" path then stream_handler path body
  else if path = "/upgrade" then
    `Expert
      ( Http.Response.make ~status:`Switching_protocols (),
        fun _input output ->
          upgraded := path :: !upgraded;
          Eio.Buf_write.string output "upgraded\n";
          Eio.Buf_write.flush output )
  else if path = "/te" then with_header "Transfer-Encoding" "chunked"
  else if path = "/nocontent" then
    Ws_http.respond ~status:`No_content "not sent"
  else if path = "/notmodified" then
    Ws_http.respond ~status:`Not_modified "not sent"
  else if path = "/close" then with_header "Connection" "Close"
  else if path = "/closelist" then with_header "Connection" "x, close"
  else if starts_with "/read" path then
    let max =
      if starts_with "/readbig" path then Some 1_000_000
      else if starts_with "/readsmall" path then Some 10
      else None
    in
    match Body_api.read ?max body with
    | Ok s ->
        Ws_http.respond ~status:`OK
          (Printf.sprintf "path=%s len=%d\n" path (String.length s))
    | Error _ -> Ws_http.respond ~status:`Internal_server_error ""
  else if starts_with "/drop" path then (
    Ws_http.Connection.drop connection;
    Ws_http.respond ~status:`OK ("path=" ^ path ^ "\n"))
  else Ws_http.respond ~status:`OK ("path=" ^ path ^ "\n")

let max_drain = 64 * 1024
let generous = Ws_http.default_limits

let short =
  {
    generous with
    head_timeout = 0.6;
    keep_alive_timeout = 0.6;
    linger_timeout = 0.6;
    body_timeout = 0.6;
    max_body = 1024;
    max_drain;
  }

let serve ?body_mode ?peer_key ~sw ~net ~clock limits =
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
      Ws_http.run ~clock ~limits ?body_mode ?peer_key socket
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
let read_raw env flow ~quiet =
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
  (Buffer.contents buf, ended)

let read_all env flow ~quiet =
  let out, ended = read_raw env flow ~quiet in
  parse out ended

(* The bytes the server wrote, and whether it ended the connection. *)
let exchange_raw ?(port = fun env -> env.port) ?(quiet = 0.3) env bytes =
  Eio.Switch.run @@ fun sw ->
  let flow =
    Eio.Net.connect ~sw env.net (`Tcp (Eio.Net.Ipaddr.V4.loopback, port env))
  in
  (* a server that refused early may have closed before all is sent *)
  (try Eio.Flow.copy_string bytes flow with Eio.Io _ -> ());
  read_raw env flow ~quiet

let exchange ?port ?quiet env bytes =
  let out, ended = exchange_raw ?port ?quiet env bytes in
  parse out ended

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

(* A malformed chunked body: the body is read before the handler runs, so,
   as in aiohttp, 400 before any handler, and the end of the connection. *)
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
      invoked := [];
      check outcome label refused (exchange env (bytes ^ third));
      check Alcotest.(list string) (label ^ ": handler calls") [] !invoked)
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

let elapsed env f =
  let t0 = Eio.Time.now env.clock in
  let r = f () in
  (r, Eio.Time.now env.clock -. t0)

let expect_ended_within env label limit (o, dt) =
  check Alcotest.bool (label ^ ": ended") true o.ended;
  if dt > limit then Alcotest.failf "%s: ended after %.1f s" label dt

(* ------------------------------------------------------- strict parsing *)

(* Each case is followed by [GET /next]: aiohttp 3.14 (its C parser) answers
   400 before any handler runs and ends the connection, so neither the
   request nor [/next] is served, and nothing after the refusal is read as a
   request. *)
let next = "GET /next HTTP/1.1\r\nHost: x\r\n\r\n"
let te body = post [ chunked ] body
let after_last trailer = te ("5\r\nxxxxx\r\n0\r\n" ^ trailer ^ "\r\n")

let trailers n =
  String.concat "" (List.init n (fun i -> Printf.sprintf "T-%d: v\r\n" i))

(* Every case is run; the failure lists all the cases that differ. *)
let check_all label cases expected run =
  let wrong =
    List.filter_map
      (fun (case, bytes) ->
        let got = run bytes in
        if got = expected then None
        else Some (Format.asprintf "  %s: %a" case pp_outcome got))
      cases
  in
  if wrong <> [] then
    Alcotest.failf "%s, expected %a:\n%s" label pp_outcome expected
      (String.concat "\n" wrong)

let strict_refusals =
  [
    (* trailers *)
    ("trailer without colon", after_last "junk\r\n");
    ("bare CR in a trailer", after_last "X: a\rb\r\n");
    ("folded trailer", after_last "X: a\r\n b\r\n");
    ("trailer starting with a blank", after_last " X: a\r\n");
    ("NUL in a trailer", after_last "X: a\000b\r\n");
    ("control in a trailer", after_last "X: a\001b\r\n");
    ("DEL in a trailer", after_last "X: a\127b\r\n");
    ("vertical tab in a trailer", after_last "X: a\011b\r\n");
    ("trailer name not a token", after_last "X(: a\r\n");
    ("trailer name with DEL", after_last "X\127: a\r\n");
    ("blank before a trailer colon", after_last "X : a\r\n");
    ("empty trailer name", after_last ": a\r\n");
    ("Content-Length trailer", after_last "Content-Length: 5\r\n");
    ("content-length trailer", after_last "content-length: 0\r\n");
    ("Transfer-Encoding trailer", after_last "Transfer-Encoding: chunked\r\n");
    ("Host trailer", after_last "Host: y\r\n");
    ( "trailer line of 8191 bytes",
      after_last ("X: " ^ String.make 8188 'a' ^ "\r\n") );
    ( "head and trailer fields above max_headers",
      post [ chunked ] ("5\r\nxxxxx\r\n0\r\n" ^ trailers 128 ^ "\r\n") );
    ( "trailers after many head fields",
      post
        [ headers 10; chunked ]
        ("5\r\nxxxxx\r\n0\r\n" ^ trailers 127 ^ "\r\n") );
    ("no CRLF after the last chunk", te "5\r\nxxxxx\r\n0\r\n");
    ("bare LF after the last chunk", te "5\r\nxxxxx\r\n0\r\n\n");
    ("only CR after the last chunk", te "5\r\nxxxxx\r\n0\r\n\r");
    (* chunk extensions *)
    ("empty extension", te "5;\r\nxxxxx\r\n0\r\n\r\n");
    ("bare CR in an extension", te "5;a\rb\r\nxxxxx\r\n0\r\n\r\n");
    ("NUL in an extension", te "5;a\000b\r\nxxxxx\r\n0\r\n\r\n");
    ("control in an extension", te "5;a\001b\r\nxxxxx\r\n0\r\n\r\n");
    ("tab in an extension", te "5;a\tb\r\nxxxxx\r\n0\r\n\r\n");
    ("blank after ;", te "5; a=b\r\nxxxxx\r\n0\r\n\r\n");
    ("blank in an extension", te "5;a b\r\nxxxxx\r\n0\r\n\r\n");
    ("blank after an extension", te "5;a \r\nxxxxx\r\n0\r\n\r\n");
    ("two semicolons", te "5;;\r\nxxxxx\r\n0\r\n\r\n");
    ("trailing semicolon", te "5;a;\r\nxxxxx\r\n0\r\n\r\n");
    ("trailing semicolon after a value", te "5;a=b;\r\nxxxxx\r\n0\r\n\r\n");
    ("two equal signs", te "5;a=b=c\r\nxxxxx\r\n0\r\n\r\n");
    ("bytes after a quoted value", te "5;a=\"b\"c\r\nxxxxx\r\n0\r\n\r\n");
    ("unterminated quoted value", te "5;a=\"b\r\nxxxxx\r\n0\r\n\r\n");
    ("DEL in a quoted value", te "5;a=\"\127\"\r\nxxxxx\r\n0\r\n\r\n");
    ("control after a backslash", te "5;a=\"\\\001\"\r\nxxxxx\r\n0\r\n\r\n");
    ("comma in an extension", te "5;a,b\r\nxxxxx\r\n0\r\n\r\n");
    ("high byte in a token value", te "5;a=\255\r\nxxxxx\r\n0\r\n\r\n");
    ("tab after a chunk size", te "5\t\r\nxxxxx\r\n0\r\n\r\n");
    ("empty extension on the last chunk", te "5\r\nxxxxx\r\n0;\r\n\r\n");
    ("chunk size of 17 hex digits", te "10000000000000000\r\nxxxxx\r\n0\r\n\r\n");
    (* request line *)
    ("lower-case method", "get /a HTTP/1.1\r\nHost: x\r\n\r\n");
    ("method not a token", "G(T /a HTTP/1.1\r\nHost: x\r\n\r\n");
    ("unknown method", "FOO /a HTTP/1.1\r\nHost: x\r\n\r\n");
    ("unknown token method", "GETX /a HTTP/1.1\r\nHost: x\r\n\r\n");
    ("PRI", "PRI /a HTTP/1.1\r\nHost: x\r\n\r\n");
    ("RTSP method", "DESCRIBE /a HTTP/1.1\r\nHost: x\r\n\r\n");
    ( "method of 40 characters",
      String.make 40 'A' ^ " /a HTTP/1.1\r\nHost: x\r\n\r\n" );
    ("empty target", "GET  HTTP/1.1\r\nHost: x\r\n\r\n");
    ("control in the target", "GET /a\001b HTTP/1.1\r\nHost: x\r\n\r\n");
    ("tab in the target", "GET /a\tb HTTP/1.1\r\nHost: x\r\n\r\n");
    ("bare CR in the target", "GET /a\rb HTTP/1.1\r\nHost: x\r\n\r\n");
    ("DEL in the target", "GET /a\127b HTTP/1.1\r\nHost: x\r\n\r\n");
    ("high byte in the target", "GET /a\255b HTTP/1.1\r\nHost: x\r\n\r\n");
    ("UTF-8 in the target", "GET /\195\169 HTTP/1.1\r\nHost: x\r\n\r\n");
    ("authority form", "GET x:80 HTTP/1.1\r\nHost: x\r\n\r\n");
    ("authority form with a path", "GET h:80/a HTTP/1.1\r\nHost: x\r\n\r\n");
    ( "quote in an absolute host",
      "GET http://h\"x/a HTTP/1.1\r\nHost: x\r\n\r\n" );
    ("scheme with a digit", "GET 1h://x HTTP/1.1\r\nHost: x\r\n\r\n");
    ("scheme without //", "GET http:h HTTP/1.1\r\nHost: x\r\n\r\n");
    ("scheme without the first /", "GET http:x/a HTTP/1.1\r\nHost: x\r\n\r\n");
    ("empty scheme", "GET ://x HTTP/1.1\r\nHost: x\r\n\r\n");
    (* Transfer-Encoding *)
    ( "tab after chunked",
      post [ "Transfer-Encoding: chunked\t\r\n" ] "0\r\n\r\n" );
    ( "blank and tab after chunked",
      post [ "Transfer-Encoding: chunked \t\r\n" ] "0\r\n\r\n" );
    ( "tab after the last chunked",
      post [ "Transfer-Encoding: gzip,chunked\t\r\n" ] "0\r\n\r\n" );
    (* field values: measured before the trailing blanks are removed *)
    ( "value of 8189 bytes and two blanks",
      get ("X-A: " ^ String.make 8189 'a' ^ "  \r\n") );
    ( "value of 8190 bytes and three blanks",
      get ("X-A: " ^ String.make 8190 'a' ^ "   \r\n") );
    (* field lines that cohttp alone accepts *)
    ("bare LF inside a CRLF head", get "X-A: a\nX-B: b\r\n");
    ("NUL in a value", get "X-A: a\000b\r\n");
    ("DEL in a value", get "X-A: a\127b\r\n");
    ("control in a value", get "X-A: a\031b\r\n");
    ("folded value", get "X-A: a\r\n\tb\r\n");
    ("name not a token", get "X(y): a\r\n");
    ("name with @", get "X@y: a\r\n");
    ( "33 empty lines before the request (stricter)",
      String.concat "" (List.init 33 (fun _ -> "\r\n")) ^ get "" );
  ]

let test_strict_refusals env () =
  check_all "refused" strict_refusals refused (fun bytes ->
      exchange env (bytes ^ next))

(* What aiohttp accepts around those refusals, served with [/next]. *)
let strict_accepted =
  [
    ("trailer with an underscore", after_last "X_Y: a\r\n");
    ("tab in a trailer", after_last "X: a\tb\r\n");
    ("high byte in a trailer", after_last "X: \255b\r\n");
    ("Connection trailer", after_last "Connection: x\r\n");
    ("empty trailer value", after_last "X:\r\n");
    ( "trailer line of 8190 bytes",
      after_last ("X: " ^ String.make 8187 'a' ^ "\r\n") );
    ( "head and trailer fields at max_headers",
      post [ chunked ] ("5\r\nxxxxx\r\n0\r\n" ^ trailers 126 ^ "\r\n") );
    ("extension name", te "5;a\r\nxxxxx\r\n0\r\n\r\n");
    ("extensions", te "5;a=b;c=d;e\r\nxxxxx\r\n0\r\n\r\n");
    ("empty extension value", te "5;a=\r\nxxxxx\r\n0\r\n\r\n");
    ("empty extension name", te "5;=b\r\nxxxxx\r\n0\r\n\r\n");
    ("quoted extension value", te "5;a=\"b c\\\"\t\255\"\r\nxxxxx\r\n0\r\n\r\n");
    ("extension on the last chunk", te "5\r\nxxxxx\r\n0;a=b\r\n\r\n");
    ( "chunk size with leading zeros",
      te "0000000000000000000000000000005\r\nxxxxx\r\n0\r\n\r\n" );
    ( "blank after chunked",
      post [ "Transfer-Encoding: chunked \r\n" ] "0\r\n\r\n" );
    ( "tab before chunked",
      post [ "Transfer-Encoding: gzip,\tchunked\r\n" ] "0\r\n\r\n" );
    ( "value of 8188 bytes and two blanks",
      post [ "X-A: " ^ String.make 8188 'a' ^ "  \r\n" ] "" );
    ( "value of 8190 bytes after blanks",
      post [ "X-A:      " ^ String.make 8190 'a' ^ "\r\n" ] "" );
    ("PROPFIND", "PROPFIND /first HTTP/1.1\r\nHost: x\r\n\r\n");
    ("M-SEARCH", "M-SEARCH /first HTTP/1.1\r\nHost: x\r\n\r\n");
    ("QUERY", "QUERY /first HTTP/1.1\r\nHost: x\r\n\r\n");
    ( "32 empty lines before the request",
      String.concat "" (List.init 32 (fun _ -> "\r\n")) ^ post [] "" );
  ]

let test_strict_accepted env () =
  check_all "accepted" strict_accepted
    (served [ "/first"; "/next" ])
    (fun bytes -> exchange env (bytes ^ next));
  check outcome "printable bytes in the path"
    (served [ "/a\"<{|}>\\^`#"; "/next" ])
    (exchange env ("GET /a\"<{|}>\\^`# HTTP/1.1\r\nHost: x\r\n\r\n" ^ next));
  check outcome "asterisk"
    (served [ "*"; "/next" ])
    (exchange env ("OPTIONS * HTTP/1.1\r\nHost: x\r\n\r\n" ^ next));
  check outcome "absolute form"
    (served [ "http://u@h:80/a?b"; "/next" ])
    (exchange env ("GET http://u@h:80/a?b HTTP/1.1\r\nHost: x\r\n\r\n" ^ next))

(* aiohttp answers CONNECT with 404 (or never, for some targets); the server
   has no CONNECT route, so it is refused (stricter). *)
let test_connect env () =
  check outcome "CONNECT" refused
    (exchange env ("CONNECT x:80 HTTP/1.1\r\nHost: x\r\n\r\n" ^ next));
  check outcome "CONNECT, origin form" refused
    (exchange env ("CONNECT /a HTTP/1.1\r\nHost: x\r\n\r\n" ^ next))

(* ---------------------------------------------------------------- Expect *)

let expect value body =
  post [ "Content-Length: 5\r\n"; "Expect: " ^ value ^ "\r\n" ] body

(* aiohttp, before the handler: in HTTP/1.1, the first Expect field, its
   leading blanks removed, is ignored when empty, answered with 100 Continue
   when [100-continue] (any case), and with 417 otherwise; after a 417 the
   body is skipped and the connection goes on. *)
let test_expect env () =
  let continued =
    {
      statuses = [ 100; 200; 200 ];
      paths = [ "/first"; "/next" ];
      ended = false;
    }
  in
  let failed =
    { statuses = [ 417; 200 ]; paths = [ "/next" ]; ended = false }
  in
  check outcome "100-continue" continued
    (exchange env (expect "100-continue" "xxxxx" ^ next));
  check outcome "100-Continue" continued
    (exchange env (expect "100-CONTINUE" "xxxxx" ^ next));
  check outcome "leading blanks" continued
    (exchange env (expect " \t100-continue" "xxxxx" ^ next));
  check outcome "trailing blank" failed
    (exchange env (expect "100-continue " "xxxxx" ^ next));
  check outcome "trailing tab" failed
    (exchange env (expect "100-continue\t" "xxxxx" ^ next));
  check outcome "unknown" failed (exchange env (expect "foo" "xxxxx" ^ next));
  check outcome "list" failed
    (exchange env (expect "100-continue, foo" "xxxxx" ^ next));
  check outcome "empty"
    (served [ "/first"; "/next" ])
    (exchange env (expect " " "xxxxx" ^ next));
  check outcome "first field only" failed
    (exchange env
       (post [ "Expect: foo\r\n"; "Expect: 100-continue\r\n" ] "" ^ next));
  check outcome "first field empty"
    (served [ "/first"; "/next" ])
    (exchange env (post [ "Expect: \r\n"; "Expect: foo\r\n" ] "" ^ next));
  check outcome "unknown, large body" failed
    (exchange env
       (post
          [ "Content-Length: 100000\r\n"; "Expect: foo\r\n" ]
          (String.make 100000 'x')
       ^ next));
  check outcome "HTTP/1.0"
    (served [ "/first"; "/next" ])
    (exchange env
       ("POST /first HTTP/1.0\r\n\
         Host: x\r\n\
         Connection: keep-alive\r\n\
         Content-Length: 5\r\n\
         Expect: foo\r\n\
         \r\n\
         xxxxx" ^ next))

(* ------------------------------------------------------------------ body *)

let read_post ?(path = "/read") headers body =
  "POST " ^ path ^ " HTTP/1.1\r\nHost: x\r\n" ^ String.concat "" headers
  ^ "\r\n" ^ body

(* A handler reads at most max_body bytes (aiohttp's client_max_size): beyond
   it, 413, then the rest of the body is skipped and the connection goes on,
   as in aiohttp. *)
let test_body_read env () =
  let mib = 1024 * 1024 in
  let fixed n =
    read_post [ Printf.sprintf "Content-Length: %d\r\n" n ] (String.make n 'x')
    ^ next
  in
  check outcome "1 MiB"
    (served [ Printf.sprintf "/read len=%d" mib; "/next" ])
    (exchange env ~quiet:1.0 (fixed mib));
  let too_large =
    { statuses = [ 413; 200 ]; paths = [ "/next" ]; ended = false }
  in
  check outcome "1 MiB + 1" too_large
    (exchange env ~quiet:1.0 (fixed (mib + 1)));
  check outcome "2 MB" too_large (exchange env ~quiet:1.0 (fixed 2_000_000));
  check outcome "chunked 1 MiB + 1" too_large
    (exchange env ~quiet:1.0
       (read_post [ chunked ]
          (Printf.sprintf "%x\r\n%s\r\n0\r\n\r\n" (mib + 1)
             (String.make (mib + 1) 'x'))
       ^ next));
  check outcome "malformed chunked body read" refused
    (exchange env (read_post [ chunked ] "5\r\nxxxxxyy\r\n0\r\n\r\n" ^ next));
  check outcome "malformed chunked body not read" refused
    (exchange env (post [ chunked ] "5\r\nxxxxxyy\r\n0\r\n\r\n" ^ next))

(* A body sent slowly or not at all ends the connection within body_timeout,
   without a response (aiohttp waits without a bound). *)
let test_body_timeout env () =
  let o, dt =
    elapsed env (fun () ->
        exchange env ~port:on_short ~quiet:3.0
          (post [ "Content-Length: 10\r\n" ] "ab"))
  in
  expect_ended_within env "body never completed" 1.5 (o, dt);
  check Alcotest.(list int) "no response" [] o.statuses;
  let o, dt =
    elapsed env (fun () ->
        Eio.Switch.run @@ fun sw ->
        let flow =
          Eio.Net.connect ~sw env.net
            (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.short_port))
        in
        Eio.Flow.copy_string (post [ "Content-Length: 100\r\n" ] "") flow;
        let rec drip n =
          if n > 0 then
            match Eio.Flow.copy_string "x" flow with
            | () ->
                Eio.Time.sleep env.clock 0.2;
                drip (n - 1)
            | exception Eio.Io _ -> ()
        in
        drip 15;
        read_all env flow ~quiet:3.0)
  in
  expect_ended_within env "dripped body" 1.5 (o, dt);
  check Alcotest.(list int) "no response to the dripped body" [] o.statuses

(* A handler may read beyond max_body with a larger [max]: what was not read
   before it is due within body_timeout too. *)
let test_body_read_beyond env () =
  check outcome "5000 bytes, max_body 1024"
    (served [ "/readbig len=5000"; "/next" ])
    (exchange env ~port:on_short
       (read_post ~path:"/readbig"
          [ "Content-Length: 5000\r\n" ]
          (String.make 5000 'x')
       ^ next));
  let o, dt =
    elapsed env (fun () ->
        exchange env ~port:on_short ~quiet:3.0
          (read_post ~path:"/readbig"
             [ "Content-Length: 100000\r\n" ]
             (String.make 2000 'x')))
  in
  expect_ended_within env "rest never sent" 1.5 (o, dt);
  check Alcotest.(list int) "no response" [] o.statuses

(* A handler's [max] below what was read before it: 413. A chunked body
   malformed beyond max_body, found by the handler's read: 400 and the end of
   the connection, whatever the handler answers. *)
let test_body_read_errors env () =
  check outcome "11 bytes, max 10"
    { statuses = [ 413; 200 ]; paths = [ "/next" ]; ended = false }
    (exchange env
       (read_post ~path:"/readsmall"
          [ "Content-Length: 11\r\n" ]
          (String.make 11 'x')
       ^ next));
  check outcome "10 bytes, max 10"
    (served [ "/readsmall len=10"; "/next" ])
    (exchange env
       (read_post ~path:"/readsmall"
          [ "Content-Length: 10\r\n" ]
          (String.make 10 'x')
       ^ next));
  check outcome "malformed after max_body" refused
    (exchange env ~port:on_short
       (read_post ~path:"/readbig" [ chunked ]
          (Printf.sprintf "7d0\r\n%s\r\nzz\r\n" (String.make 2000 'x'))
       ^ next))

(* A chunked body malformed beyond max_body, ignored by the handler: its
   response is sent, then the skipping of the rest finds the error and ends
   the connection ([/next] is never read). *)
let test_malformed_after_prefetch env () =
  invoked := [];
  check outcome "malformed after max_body, body ignored"
    { (served [ "/first" ]) with ended = true }
    (exchange env ~port:on_short ~quiet:2.0
       (post [ chunked ]
          (Printf.sprintf "7d0\r\n%s\r\nzz\r\n" (String.make 2000 'x'))
       ^ next));
  check Alcotest.(list string) "handler calls" [ "/first" ] !invoked

(* One deadline for the body, body_timeout (2 s here) after its head: a
   handler that reads beyond max_body gets what is left of it, not a new
   body_timeout. The prefetch ends at 1.2 s, the rest comes at 2.6 s. *)
let test_body_deadline env () =
  let o, dt =
    elapsed env (fun () ->
        Eio.Switch.run @@ fun sw ->
        let flow =
          Eio.Net.connect ~sw env.net
            (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.slow_body_port))
        in
        let send s = try Eio.Flow.copy_string s flow with Eio.Io _ -> () in
        send
          (read_post ~path:"/readbig"
             [ "Content-Length: 5000\r\n" ]
             (String.make 1000 'x'));
        Eio.Time.sleep env.clock 1.2;
        send (String.make 100 'x');
        Eio.Time.sleep env.clock 1.4;
        send (String.make 3900 'x' ^ next);
        read_all env flow ~quiet:1.5)
  in
  expect_ended_within env "body after its deadline" 3.5 (o, dt);
  check Alcotest.(list int) "no response" [] o.statuses

(* RFC 9110, section 7.8: the WebSocket bytes follow the request, so the 101
   is written only once the request's body has been read to its end. A body
   left unread (beyond max_body here) gets 400 and the end of the connection,
   and the upgraded connection is never run. *)
let test_upgrade_framing env () =
  let upgrade ?(meth = "GET") headers body =
    meth ^ " /upgrade HTTP/1.1\r\nHost: x\r\n" ^ String.concat "" headers
    ^ "\r\n" ^ body
  in
  let switched = { statuses = [ 101 ]; paths = []; ended = true } in
  let case label expected expected_upgraded bytes =
    upgraded := [];
    check outcome label expected (exchange env ~port:on_short ~quiet:1.0 bytes);
    check
      Alcotest.(list string)
      (label ^ ": upgraded") expected_upgraded !upgraded
  in
  case "no body" switched [ "/upgrade" ] (upgrade [] "");
  case "body read before the handler" switched [ "/upgrade" ]
    (upgrade ~meth:"POST" [ "Content-Length: 10\r\n" ] (String.make 10 'x'));
  case "chunked body read before the handler" switched [ "/upgrade" ]
    (upgrade ~meth:"POST" [ chunked ] "a\r\n0123456789\r\n0\r\n\r\n");
  case "body beyond max_body" refused []
    (upgrade ~meth:"POST" [ "Content-Length: 5000\r\n" ] (String.make 5000 'x'));
  case "chunked body beyond max_body" refused []
    (upgrade ~meth:"POST" [ chunked ]
       (Printf.sprintf "7d0\r\n%s\r\n0\r\n\r\n" (String.make 2000 'x')))

let contains out s =
  let n = String.length out and p = String.length s in
  let rec go i = i + p <= n && (String.sub out i p = s || go (i + 1)) in
  go 0

(* The first response of [out]: up to the second status line. *)
let first_response out =
  let rec go i =
    if i + 9 > String.length out then out
    else if String.sub out i 9 = "HTTP/1.1 " then String.sub out 0 i
    else go (i + 1)
  in
  go 1

let has_field out name = contains (String.lowercase_ascii out) ("\n" ^ name)

(* A [`Response] is framed by its length alone: a [Transfer-Encoding] the
   handler set is not sent with it; a 204 has neither a length nor a body
   (as aiohttp's [should_remove_content_length] and [must_be_empty_body]). *)
let test_response_framing env () =
  (* every case is run; the failure lists all those that differ *)
  let wrong = ref [] in
  let expect label ok = if not ok then wrong := label :: !wrong in
  let out, _ = exchange_raw env (get ~target:"/te" "" ^ next) in
  expect "Transfer-Encoding not sent" (not (has_field out "transfer-encoding:"));
  expect "after a handler's Transfer-Encoding"
    (parse out false = served [ "/te"; "/next" ]);
  List.iter
    (fun (target, status) ->
      let out, _ = exchange_raw env (get ~target "" ^ next) in
      let first = first_response out in
      let label what = Printf.sprintf "%d %s" status what in
      expect
        (label "without content-length")
        (not (has_field first "content-length:"));
      expect
        (label "without transfer-encoding")
        (not (has_field first "transfer-encoding:"));
      expect (label "without a body") (not (contains first "not sent"));
      expect
        (label "then the next request")
        (parse out false
        = { statuses = [ status; 200 ]; paths = [ "/next" ]; ended = false }))
    [ ("/nocontent", 204); ("/notmodified", 304) ];
  if !wrong <> [] then
    Alcotest.failf "response framing:\n  %s"
      (String.concat "\n  " (List.rev !wrong))

(* A response with [Connection: close] ends the connection: the request
   pipelined after it is never handed to the handler. *)
let test_response_close env () =
  check_all "Connection: close in the response"
    [ ("/close", "/close"); ("/closelist", "/closelist") ]
    { statuses = [ 200 ]; paths = [ "the target" ]; ended = true }
    (fun target ->
      invoked := [];
      let o = exchange env ~quiet:2.0 (get ~target "" ^ next) in
      if o = { (served [ target ]) with ended = true } && !invoked = [ target ]
      then { o with paths = [ "the target" ] }
      else o)

(* ------------------------------------------------------- streamed body *)

let on_streamed env = env.streamed_port

let stream_post ?(path = "/stream") headers body =
  "POST " ^ path ^ " HTTP/1.1\r\nHost: x\r\n" ^ String.concat "" headers
  ^ "\r\n" ^ body

let length n = Printf.sprintf "Content-Length: %d\r\n" n

(* A streamed body is not bounded by max_body (1024 here) but by the mode's
   [max] (4096), and the connection goes on after it. *)
(* Field values reach the handler as aiohttp reads them: leading blanks
   removed, trailing ones kept (cohttp trims both). *)
let test_raw_values env () =
  check outcome "trailing blanks kept"
    (served [ "/value v=[a b \t|c ]" ])
    (exchange env
       "GET /value HTTP/1.1\r\nHost: x\r\nX-V:  a b \t\r\nX-V:c \r\n\r\n")

let test_streamed_beyond env () =
  check outcome "3000 bytes"
    (served [ "/stream len=3000"; "/next" ])
    (exchange env ~port:on_streamed
       (stream_post [ length 3000 ] (String.make 3000 'x') ^ next));
  check outcome "3000 bytes, chunked"
    (served [ "/stream len=3000"; "/next" ])
    (exchange env ~port:on_streamed
       (stream_post [ chunked ]
          (Printf.sprintf "bb8\r\n%s\r\n0\r\nX-T: v\r\n\r\n"
             (String.make 3000 'x'))
       ^ next));
  check outcome "exactly max"
    (served [ "/stream len=4096"; "/next" ])
    (exchange env ~port:on_streamed
       (stream_post [ length stream_max ] (String.make stream_max 'x') ^ next))

(* The handler runs once the head is read, before any of the body: a
   buffered body that never comes gets no response (test_body_timeout). *)
let test_streamed_handler_first env () =
  let o, dt =
    elapsed env (fun () ->
        exchange env ~port:on_streamed ~quiet:3.0
          (stream_post ~path:"/streamearly" [ length 10 ] ""))
  in
  check outcome "answered before the body"
    { statuses = [ 200 ]; paths = [ "/streamearly" ]; ended = true }
    o;
  if dt > 1.5 then Alcotest.failf "ended after %.1f s" dt

let test_streamed_bound env () =
  let too_large = { statuses = [ 413 ]; paths = []; ended = true } in
  check outcome "max + 1" too_large
    (exchange env ~port:on_streamed
       (stream_post
          [ length (stream_max + 1) ]
          (String.make (stream_max + 1) 'x')
       ^ next));
  check outcome "max + 1, chunked" too_large
    (exchange env ~port:on_streamed
       (stream_post [ chunked ]
          (Printf.sprintf "%x\r\n%s\r\n0\r\n\r\n" (stream_max + 1)
             (String.make (stream_max + 1) 'x'))
       ^ next))

let test_streamed_malformed env () =
  check outcome "bad CRLF after a chunk" refused
    (exchange env ~port:on_streamed
       (stream_post [ chunked ] "5\r\nxxxxxyy\r\n0\r\n\r\n" ^ next));
  check outcome "bad size" refused
    (exchange env ~port:on_streamed
       (stream_post [ chunked ] "zz\r\nxxxxx\r\n0\r\n\r\n" ^ next))

(* Each piece is due within body_timeout (0.6 s): a body that stops ends the
   connection without a response; one that keeps coming is relayed whole. *)
(* After a malformed or incomplete body the connection is never reused, even
   when the handler would go on: nothing after the broken body is read as a
   request. *)
let test_streamed_not_reused env () =
  check outcome "malformed"
    { statuses = [ 200 ]; paths = [ "/streamreuse error" ]; ended = true }
    (exchange env ~port:on_streamed
       (stream_post ~path:"/streamreuse" [ chunked ] "5\r\nxxxxxyy\r\n0\r\n\r\n"
       ^ next));
  let o =
    Eio.Switch.run @@ fun sw ->
    let flow =
      Eio.Net.connect ~sw env.net
        (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.streamed_port))
    in
    Eio.Flow.copy_string
      (stream_post ~path:"/streamreuse" [ length 10 ] "ab")
      flow;
    (* past body_timeout (0.6 s): the piece is [`Incomplete] *)
    Eio.Time.sleep env.clock 1.0;
    (try Eio.Flow.copy_string ("cdefghij" ^ next) flow with Eio.Io _ -> ());
    read_all env flow ~quiet:1.0
  in
  check
    Alcotest.(list string)
    "incomplete, then the rest and a request" [ "/streamreuse error" ] o.paths

(* Pieces given are not kept: a whole read after one is [`Incomplete]. *)
let test_streamed_piece_then_read env () =
  check outcome "a piece, then read"
    {
      statuses = [ 200 ];
      paths = [ "/streampieceread incomplete" ];
      ended = true;
    }
    (exchange env ~port:on_streamed
       (stream_post ~path:"/streampieceread"
          [ length 3000 ]
          (String.make 3000 'x')))

let test_streamed_timeout env () =
  let o, dt =
    elapsed env (fun () ->
        exchange env ~port:on_streamed ~quiet:3.0
          (stream_post [ length 10 ] "ab"))
  in
  expect_ended_within env "body stopped" 1.5 (o, dt);
  check Alcotest.(list int) "no response" [] o.statuses;
  let o =
    Eio.Switch.run @@ fun sw ->
    let flow =
      Eio.Net.connect ~sw env.net
        (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.streamed_port))
    in
    Eio.Flow.copy_string (stream_post [ length 8 ] "") flow;
    for _ = 1 to 8 do
      Eio.Time.sleep env.clock 0.2;
      Eio.Flow.copy_string "x" flow
    done;
    read_all env flow ~quiet:1.0
  in
  check
    Alcotest.(list string)
    "a dripped body, each piece in time" [ "/stream len=8" ] o.paths

(* An upgrade whose streamed body the handler left unread is refused (see
   test_upgrade_framing): none of the body is read as the upgraded
   protocol's bytes. *)
let test_expert_unread_body env () =
  check outcome "streamed, body unread" refused
    (exchange env ~port:on_streamed ~quiet:1.0
       (Printf.sprintf
          "GET /expert-streamed HTTP/1.1\r\n\
           Host: x\r\n\
           Content-Length: 20\r\n\
           \r\n"
       ^ String.make 20 'x' ^ "HELLO"))

(* ----------------------------------------------------------------- pool *)

(* A connection that sent nothing and waits (the generous head timeout). *)
let idle env port =
  let sw_ref = ref None in
  let ready, set_ready = Eio.Promise.create () in
  let finished, finish = Eio.Promise.create () in
  let ended = ref false in
  Eio.Fiber.fork_daemon ~sw:env.sw (fun () ->
      Eio.Switch.run (fun sw ->
          sw_ref := Some sw;
          let flow =
            Eio.Net.connect ~sw env.net
              (`Tcp (Eio.Net.Ipaddr.V4.loopback, port))
          in
          Eio.Promise.resolve set_ready ();
          let buf = Cstruct.create 16 in
          Eio.Fiber.first
            (fun () ->
              (try
                 while true do
                   ignore (Eio.Flow.single_read flow buf)
                 done
               with End_of_file | Eio.Io _ -> ());
              ended := true)
            (fun () -> Eio.Promise.await finished));
      `Stop_daemon);
  Eio.Promise.await ready;
  (* let the server register it *)
  Eio.Time.sleep env.clock 0.05;
  (ended, fun () -> Eio.Promise.resolve finish ())

let two_requests path =
  Printf.sprintf
    "GET %s HTTP/1.1\r\nHost: x\r\n\r\nGET /again HTTP/1.1\r\nHost: x\r\n\r\n"
    path

(* Three places, one reserved: unproven connections that hold every place do
   not keep out a new one that proves itself on its first request; the oldest
   unproven one is dropped for it. Before, it waited in the backlog for a
   head timeout. *)
let test_reserved env () =
  let a = idle env env.pool_port in
  let b = idle env env.pool_port in
  let c = idle env env.pool_port in
  let o =
    exchange env
      ~port:(fun env -> env.pool_port)
      ~quiet:0.5 (two_requests "/promote")
  in
  check outcome "served, and kept for a second request"
    (served [ "/promote"; "/again" ])
    o;
  check
    Alcotest.(list bool)
    "the oldest unproven ones were dropped" [ true; true; false ]
    (List.map (fun (ended, _) -> !ended) [ a; b; c ]);
  List.iter (fun (_, close) -> close ()) [ a; b; c ]

(* A connection that does not prove itself takes the place of the oldest
   unproven one too, but is never kept beyond the unproven places. *)
let test_unproven_evicted env () =
  let a = idle env env.pool_port in
  let b = idle env env.pool_port in
  let o =
    exchange env
      ~port:(fun env -> env.pool_port)
      ~quiet:0.5 (two_requests "/plain")
  in
  check outcome "served" (served [ "/plain"; "/again" ]) o;
  check Alcotest.bool "the oldest dropped" true !(fst a);
  check Alcotest.bool "the second kept" false !(fst b);
  List.iter (fun (_, close) -> close ()) [ a; b ]

(* At most two unproven connections per capped peer: a third is closed at
   once without a response; a promoted one no longer counts. *)
let test_per_peer env () =
  let a = idle env env.peer_port in
  let b = idle env env.peer_port in
  check outcome "third: closed at once"
    { statuses = []; paths = []; ended = true }
    (exchange env
       ~port:(fun env -> env.peer_port)
       ~quiet:0.5 (get ~target:"/h" ""));
  List.iter (fun (_, close) -> close ()) [ a; b ];
  Eio.Time.sleep env.clock 0.1;
  (* a promoted connection leaves the count *)
  Eio.Switch.run @@ fun sw ->
  let promoted =
    Eio.Net.connect ~sw env.net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.peer_port))
  in
  Eio.Flow.copy_string (get ~target:"/promote" "") promoted;
  Eio.Time.sleep env.clock 0.1;
  let c = idle env env.peer_port in
  check outcome "a second unproven one, beside a promoted one" (served [ "/h" ])
    (exchange env
       ~port:(fun env -> env.peer_port)
       ~quiet:0.3 (get ~target:"/h" ""));
  (snd c) ()

(* ----------------------------------------------------------- connection *)

(* A handler that drops its connection: [/next], already buffered, is never
   given to the handler. *)
let test_dropped env () =
  invoked := [];
  ignore (exchange env ("GET /drop HTTP/1.1\r\nHost: x\r\n\r\n" ^ next));
  check Alcotest.(list string) "handler calls" [ "/drop" ] !invoked

(* After a request that is not keep-alive, the connection ends. *)
let test_not_keep_alive env () =
  check outcome "Connection: close"
    { (served [ "/h" ]) with ended = true }
    (exchange env ~quiet:2.0 (get "Connection: close\r\n"));
  check outcome "HTTP/1.0"
    { (served [ "/h" ]) with ended = true }
    (exchange env ~quiet:2.0 "GET /h HTTP/1.0\r\n\r\n")

(* ---------------------------------------------------------------- timeouts *)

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

(* Before the handler, max_body + 1 bytes of the body are read; after its
   response, at most max_drain more are skipped. One more byte and the
   connection ends after the response instead (aiohttp reads any size for up
   to 10 s). *)
let test_drain_bound env () =
  let body n =
    post [ Printf.sprintf "Content-Length: %d\r\n" n ] (String.make n 'a')
    ^ third
  in
  let skippable = short.max_body + 1 + max_drain in
  check outcome "max_body + 1 + max_drain bytes"
    (served [ "/first"; "/third" ])
    (exchange env ~port:on_short (body skippable));
  check outcome "one byte more"
    { (served [ "/first" ]) with ended = true }
    (exchange env ~port:on_short ~quiet:3.0 (body (skippable + 1)))

(* A body larger than max_body that stops coming: answered, then ended after
   linger_timeout. *)
let test_drain_timeout env () =
  let o, dt =
    elapsed env (fun () ->
        exchange env ~port:on_short ~quiet:3.0
          (post [ "Content-Length: 100000\r\n" ] (String.make 2000 'a')))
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

(* With max_connections = 1: a connection its handler dropped frees its
   place, though its response could not be written. *)
let test_dropped_frees env () =
  invoked := [];
  Eio.Switch.run @@ fun sw ->
  (* the first client stays connected and never closes its side *)
  let first =
    Eio.Net.connect ~sw env.net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, env.capped_port))
  in
  Eio.Flow.copy_string ("GET /drop HTTP/1.1\r\nHost: x\r\n\r\n" ^ next) first;
  check Alcotest.bool "dropped" true (read_all env first ~quiet:1.0).ended;
  check outcome "next connection served" (served [ "/h" ])
    (exchange env ~port:(fun env -> env.capped_port) (get ""));
  check Alcotest.(list string) "handler calls" [ "/h"; "/drop" ] !invoked

let test_default_limits () =
  let d = Ws_http.default_limits in
  check Alcotest.int "max_connections" 256 d.max_connections;
  check Alcotest.int "max_headers" 128 d.max_headers;
  check Alcotest.int "max_field" 8190 d.max_field;
  check Alcotest.(float 0.) "keep_alive_timeout" 75. d.keep_alive_timeout;
  check Alcotest.(float 0.) "linger_timeout" 10. d.linger_timeout;
  check Alcotest.(float 0.) "body_timeout" 30. d.body_timeout;
  check Alcotest.int "max_body" (1024 * 1024) d.max_body;
  check Alcotest.int "max_drain" (1024 * 1024) d.max_drain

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
  let slow_body_port =
    serve ~sw ~net ~clock { short with body_timeout = 2.0 }
  in
  let streamed_port =
    serve ~sw ~net ~clock short ~body_mode:(fun request ->
        let r = Http.Request.resource request in
        if starts_with "/stream" r || starts_with "/expert-streamed" r then
          Ws_http.Streamed { max = stream_max }
        else Ws_http.Buffered)
  in
  let pool_port =
    serve ~sw ~net ~clock { generous with max_connections = 3; reserved = 1 }
  in
  let peer_port =
    serve ~sw ~net ~clock
      ~peer_key:(fun _ -> Some "peer")
      { generous with max_unproven_per_peer = 2 }
  in
  let env =
    {
      net;
      clock;
      port;
      short_port;
      capped_port;
      slow_body_port;
      streamed_port;
      pool_port;
      peer_port;
      sw;
    }
  in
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
      ( "strict",
        [
          case "refusals" test_strict_refusals;
          case "accepted" test_strict_accepted;
          case "CONNECT" test_connect;
          case "Expect" test_expect;
        ] );
      ( "body",
        [
          case "read bound" test_body_read;
          case "timeout" test_body_timeout;
          case "read beyond max_body" test_body_read_beyond;
          case "read errors" test_body_read_errors;
          case "malformed after max_body" test_malformed_after_prefetch;
          case "one deadline" test_body_deadline;
          case "raw field values" test_raw_values;
        ] );
      ( "response",
        [
          case "upgrade after the body" test_upgrade_framing;
          case "framing" test_response_framing;
          case "Connection: close" test_response_close;
        ] );
      ( "streamed body",
        [
          case "beyond max_body" test_streamed_beyond;
          case "handler first" test_streamed_handler_first;
          case "bound" test_streamed_bound;
          case "malformed" test_streamed_malformed;
          case "piece timeout" test_streamed_timeout;
          case "not reused after an error" test_streamed_not_reused;
          case "a piece, then read" test_streamed_piece_then_read;
          case "upgrade with an unread body" test_expert_unread_body;
        ] );
      ( "pool",
        [
          case "reserved places" test_reserved;
          case "unproven dropped" test_unproven_evicted;
          case "per peer" test_per_peer;
        ] );
      ( "connection",
        [
          case "dropped" test_dropped; case "not keep-alive" test_not_keep_alive;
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
          case "dropped frees its place" test_dropped_frees;
          Alcotest.test_case "default limits" `Quick test_default_limits;
        ] );
    ]
