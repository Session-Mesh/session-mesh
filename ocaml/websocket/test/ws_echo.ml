(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A WebSocket echo server on 127.0.0.1, for the Autobahn|Testsuite fuzzing
   client (run-autobahn.sh). Test only: no authentication, never installed.
   Usage: ws_echo.exe PORT [MAX_MESSAGE_BYTES] *)

let echo conn =
  let rec loop () =
    match Ws_conn.receive conn with
    | Ok (Text s) -> (
        match Ws_frame.Out.text s with
        | Ok frame -> (
            match Ws_conn.send conn frame with
            | Ok () -> loop ()
            | Error _ -> Ws_close.Normal)
        | Error `Invalid_utf8 -> Ws_close.Internal_error)
    | Ok (Binary s) -> (
        match Ws_conn.send conn (Ws_frame.Out.binary s) with
        | Ok () -> loop ()
        | Error _ -> Ws_close.Normal)
    | Error _ -> Ws_close.Normal
  in
  loop ()

let () =
  let port = int_of_string Sys.argv.(1) in
  let max_message =
    if Array.length Sys.argv > 2 then int_of_string Sys.argv.(2)
    else 64 * 1024 * 1024
  in
  let config = { Ws_conn.default_config with max_message; heartbeat = None } in
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio.Stdenv.clock env in
  let socket =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:64 (Eio.Stdenv.net env)
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, port))
  in
  Printf.printf "listening on %d\n%!" port;
  Ws_http.run ~clock socket
    ~on_error:(fun e -> Printf.eprintf "ws_echo: %s\n%!" (Printexc.to_string e))
    (fun connection _conn request _body ->
      match
        Ws_handshake.check
          ~meth:(Http.Request.meth request)
          ~version:(Http.Request.version request)
          (Http.Request.headers request)
      with
      | Ok key -> Ws_http.websocket ~clock config connection key echo
      | Error Unsupported_version ->
          (* RFC 6455, section 4.4: the version the server supports *)
          Ws_http.respond
            ~headers:(Http.Header.of_list [ ("Sec-WebSocket-Version", "13") ])
            ~status:`Bad_request "WebSocket version 13 expected"
      | Error
          ( Not_get | Not_http_1_1 | No_websocket_upgrade
          | No_connection_upgrade | Invalid_key ) ->
          Ws_http.respond ~status:`Bad_request "WebSocket expected")
