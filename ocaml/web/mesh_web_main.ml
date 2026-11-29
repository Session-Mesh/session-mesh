(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-web: the front server. It listens where server.py would (MESH_HOST,
   MESH_PORT) and forwards every request to server.py started with
   MESH_FRONT=1, on its Unix socket. Opt-in: nothing starts it by default. *)

let () =
  match Front_env.read ~getenv:Sys.getenv_opt with
  | Error e ->
      prerr_endline ("mesh-web: " ^ Front_env.error_message e);
      exit 2
  | Ok config ->
      let host = Front_env.Listen_host.to_string config.host in
      let port = Front_env.Port.to_int config.port in
      if not (Front_env.Listen_host.is_loopback config.host) then
        prerr_endline
          (Printf.sprintf
             "mesh-web: WARNING: listening on %S, outside loopback \
              (MESH_ALLOW_NON_LOOPBACK=1); the token and cookie travel in \
              clear unless a TLS proxy fronts every request"
             host);
      Eio_main.run @@ fun env ->
      Eio.Switch.run @@ fun sw ->
      let net = Eio.Stdenv.net env in
      let clock = Eio.Stdenv.clock env in
      let addresses =
        Eio.Net.getaddrinfo_stream ~service:(string_of_int port) net host
        |> List.filter (function `Tcp _ -> true | `Unix _ -> false)
      in
      if addresses = [] then (
        prerr_endline (Printf.sprintf "mesh-web: cannot resolve %S" host);
        exit 2);
      let sockets =
        List.map
          (fun address ->
            Eio.Net.listen ~sw ~reuse_addr:true ~backlog:128 net address)
          addresses
      in
      Printf.printf "mesh-web on http://%s:%d, forwarding to %s\n%!" host port
        (Front_env.Backend_socket.path config.backend);
      let handler connection ((_, peer), _) request body =
        Reverse_proxy.forward ~net ~clock ~backend:config.backend
          ~peer:(Reverse_proxy.Peer.of_sockaddr peer)
          connection request body
      in
      Eio.Fiber.List.iter
        (fun socket ->
          Ws_http.run ~clock
            ~on_error:(fun exn ->
              prerr_endline ("mesh-web: " ^ Printexc.to_string exn))
            socket handler)
        sockets
