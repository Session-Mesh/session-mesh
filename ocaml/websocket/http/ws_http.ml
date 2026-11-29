(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Connection = struct
  type t = {
    socket : [ `Generic ] Eio.Net.stream_socket_ty Eio.Resource.t;
    mutable dropped : bool;
  }

  let shutdown t command =
    if not t.dropped then (
      (match command with `All -> t.dropped <- true | `Send -> ());
      try Eio.Flow.shutdown t.socket (command :> Eio.Flow.shutdown_command)
      with Eio.Io _ -> ())

  let drop t = shutdown t `All
  let dropped t = t.dropped
end

let run ?max_connections ?stop ?(max_buffer = 64 * 1024) ~on_error socket
    handler =
  Eio.Net.run_server socket ?max_connections ?stop ~on_error (fun socket peer ->
      Eio.Switch.run @@ fun sw ->
      let connection =
        {
          Connection.socket :> [ `Generic ] Eio.Net.stream_socket_ty
                               Eio.Resource.t;
          dropped = false;
        }
      in
      let input = Eio.Buf_read.of_flow ~max_size:max_buffer socket in
      let server =
        Cohttp_eio.Server.make_response_action
          ~callback:(fun conn request body ->
            handler connection conn request body)
          ()
      in
      try
        Eio.Buf_write.with_flow socket @@ fun output ->
        Cohttp_eio.Server.callback server (sw, peer) input output
      with
      | Eio.Io _ when Connection.dropped connection ->
          (* the writer of a dropped connection failed on its pending bytes *)
          ()
      | Eio.Io (Eio.Net.E (Connection_reset _), _) -> ()
      | Eio.Buf_read.Buffer_limit_exceeded -> ())

let websocket ?(on_end = ignore) ~clock config connection key app =
  let response =
    Http.Response.make ~status:`Switching_protocols
      ~headers:(Http.Header.of_list (Ws_handshake.response_headers key))
      ()
  in
  `Expert
    ( response,
      fun input output ->
        (* cohttp has written the head without flushing it *)
        Eio.Buf_write.flush output;
        on_end
          (Ws_conn.serve ~clock config ~input ~output
             ~shutdown:(Connection.shutdown connection)
             app) )
