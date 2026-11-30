(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Does cohttp-eio bound a request's header block before the handler runs?
   Authentication runs in the handler, so a bound must hold before it.

   Finding: Cohttp_eio.Server.run reads with Buf_read.of_flow ~max_size:max_int,
   so a 4 MiB header line is buffered whole and the handler is called with it.
   The front server must therefore run its own accept loop and pass a bounded
   reader to Cohttp_eio.Server.callback; the second case shows that this
   refuses the same request before the handler. *)

let oversized = String.make (4 * 1024 * 1024) 'a'

let request =
  "GET /api/sessions HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: " ^ oversized
  ^ "\r\nConnection: close\r\n\r\n"

let small_request =
  "GET /api/sessions HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"

let with_server ~bounded ?(request = request) f =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let net = Eio.Stdenv.net env in
  let addr = `Tcp (Eio.Net.Ipaddr.V4.loopback, 0) in
  let socket = Eio.Net.listen ~sw ~backlog:4 ~reuse_addr:true net addr in
  let port =
    match Eio.Net.listening_addr socket with
    | `Tcp (_, p) -> p
    | `Unix _ -> assert false
  in
  let handled = ref false in
  let limit_hit = ref false in
  let callback _conn _req _body =
    handled := true;
    Cohttp_eio.Server.respond_string ~status:`OK ~body:"ok" ()
  in
  let server = Cohttp_eio.Server.make ~callback () in
  let stop, stopper = Eio.Promise.create () in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      if bounded then
        Eio.Net.run_server socket ~stop ~on_error:ignore (fun flow peer ->
            Eio.Switch.run @@ fun sw ->
            let input = Eio.Buf_read.of_flow ~max_size:(64 * 1024) flow in
            try
              Eio.Buf_write.with_flow flow @@ fun output ->
              Cohttp_eio.Server.callback server (sw, peer) input output
            with Eio.Buf_read.Buffer_limit_exceeded -> limit_hit := true)
      else Cohttp_eio.Server.run ~stop ~on_error:ignore socket server);
  let reply =
    Eio.Switch.run @@ fun sw ->
    let conn =
      Eio.Net.connect ~sw net (`Tcp (Eio.Net.Ipaddr.V4.loopback, port))
    in
    (try Eio.Flow.copy_string request conn with Eio.Io _ -> ());
    (try Eio.Flow.shutdown conn `Send with Eio.Io _ -> ());
    try Eio.Buf_read.(parse_exn take_all) conn ~max_size:65536
    with Eio.Io _ | Failure _ -> ""
  in
  Eio.Promise.resolve stopper `Stop_daemon;
  f ~handled:!handled ~limit_hit:!limit_hit ~reply

let test_unbounded_by_default () =
  with_server ~bounded:false (fun ~handled ~limit_hit:_ ~reply ->
      Alcotest.(check bool) "the handler saw a 4 MiB header" true handled;
      Alcotest.(check bool) "and answered" true (String.length reply > 0))

let test_bounded_reader_refuses () =
  with_server ~bounded:true (fun ~handled ~limit_hit ~reply:_ ->
      Alcotest.(check bool) "the reader hit its size limit" true limit_hit;
      Alcotest.(check bool) "the handler never ran" false handled)

let test_bounded_reader_serves_small () =
  with_server ~bounded:true ~request:small_request
    (fun ~handled ~limit_hit ~reply ->
      Alcotest.(check bool) "no limit hit" false limit_hit;
      Alcotest.(check bool) "the handler ran" true handled;
      Alcotest.(check bool) "and answered" true (String.length reply > 0))

let () =
  Alcotest.run "cohttp-eio header limit"
    [
      ( "header block",
        [
          Alcotest.test_case "Server.run does not bound it" `Quick
            test_unbounded_by_default;
          Alcotest.test_case "a bounded reader refuses before the handler"
            `Quick test_bounded_reader_refuses;
          Alcotest.test_case "a bounded reader serves a small request" `Quick
            test_bounded_reader_serves_small;
        ] );
    ]
