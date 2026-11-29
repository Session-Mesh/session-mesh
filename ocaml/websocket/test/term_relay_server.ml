(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The terminal WebSocket alone, for the differential test against server.py
   (tests/ws-terminal-differential.test.ts). Test only, never installed: the
   authentication here is a bare master-token Bearer check standing in for
   the server's (not under test). The order of the other checks is ws_term's.
   Usage: term_relay_server.exe PORT TOKEN_FILE PTY_SOCKET *)

let respond status body =
  `Response (Cohttp_eio.Server.respond_string ~status ~body ())

let status_body status =
  let code = Http.Status.to_int status in
  Printf.sprintf "%d: %s" code (Http.Status.reason_phrase_of_code code)

(* _int_param for ASCII decimal text *)
let int_param value default =
  match Option.bind value (fun v -> int_of_string_opt (String.trim v)) with
  | Some n -> max 2 (min 1000 n)
  | None -> default

let () =
  let port = int_of_string Sys.argv.(1) in
  let token =
    In_channel.with_open_bin Sys.argv.(2) In_channel.input_all |> String.trim
  in
  let pty_socket = Sys.argv.(3) in
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio.Stdenv.clock env in
  let net = Eio.Stdenv.net env in
  let module Pty = (val Term_session.unix_pty ~net pty_socket) in
  let module Session = Term_session.Make (Pty) in
  let socket =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:64 net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, port))
  in
  Printf.printf "listening on %d\n%!" port;
  Ws_http.run socket
    ~on_error:(fun e ->
      Printf.eprintf "term_relay_server: %s\n%!" (Printexc.to_string e))
    (fun connection ((sw, _), _) request _body ->
      let headers = Http.Request.headers request in
      let target = Http.Request.resource request in
      let path =
        match String.index_opt target '?' with
        | Some i -> String.sub target 0 i
        | None -> target
      in
      let bearer = Http.Header.get headers "authorization" in
      if bearer <> Some ("Bearer " ^ token) then
        respond `Unauthorized (status_body `Unauthorized)
      else
        match String.split_on_char '/' path with
        | [ ""; "ws"; name ] -> (
            let origin_ok =
              match Http.Header.get headers "origin" with
              | None -> true
              | Some o ->
                  String.lowercase_ascii o
                  = String.lowercase_ascii
                      ("http://"
                      ^ Option.value
                          (Http.Header.get headers "host")
                          ~default:"")
            in
            match Term_attach.Target.make ~name ~rows:40 ~cols:120 with
            | Error _ -> respond `Forbidden (status_body `Forbidden)
            | Ok _ when not origin_ok ->
                respond `Forbidden (status_body `Forbidden)
            | Ok _ -> (
                let query = Term_query.of_target target in
                let upgrade =
                  Ws_handshake.check
                    ~meth:(Http.Request.meth request)
                    ~version:(Http.Request.version request)
                    headers
                in
                match Term_negotiation.negotiate query ~upgrade with
                | Error refusal ->
                    respond `Bad_request (Term_negotiation.refusal_text refusal)
                | Ok (key, negotiation) -> (
                    let rows = int_param (Term_query.first query "rows") 40
                    and cols = int_param (Term_query.first query "cols") 120 in
                    let target =
                      Result.get_ok (Term_attach.Target.make ~name ~rows ~cols)
                    in
                    match
                      Session.attach ~sw ~clock ~timeout:5.0
                        (Session.start target negotiation)
                    with
                    | Error _ -> respond `Not_found (status_body `Not_found)
                    | Ok attached ->
                        Ws_http.websocket ~clock Ws_conn.default_config
                          connection key (fun ws ->
                            Fun.protect
                              ~finally:(fun () -> Session.release attached)
                              (fun () ->
                                let replaying = Session.upgrade attached ws in
                                let closing =
                                  match
                                    Session.admit ~still_authenticated:true
                                      ~register:(fun () ->
                                        (fst (Eio.Promise.create ()), ignore))
                                      replaying
                                  with
                                  | Ok live -> Session.relay ~wake:ignore live
                                  | Error closing -> closing
                                in
                                Session.finish closing)))))
        | _ -> respond `Not_found (status_body `Not_found))
