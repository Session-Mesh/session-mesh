(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type proxy_trust = Keep_host_proxies_only | Trust_forwarded_host

let single request name =
  match Request_view.header request name with
  | Request_view.Absent -> Ok None
  | Request_view.One v -> Ok (Some v)
  | Request_view.Many -> Error `Ambiguous

let scheme_name = function
  | Request_view.Http -> "http"
  | Request_view.Https -> "https"

let public_origin trust request =
  let scheme = Request_view.scheme request
  and host = Request_view.host request in
  match Request_view.peer request with
  | Request_view.Remote | Request_view.Unix_socket -> Ok (scheme, host)
  | Request_view.Loopback -> (
      match
        (single request "x-forwarded-host", single request "x-forwarded-proto")
      with
      | Error `Ambiguous, _ | _, Error `Ambiguous -> Error `Ambiguous
      | Ok forwarded_host, Ok forwarded_proto -> (
          let forwarded_scheme =
            match forwarded_proto with
            | Some "http" -> Request_view.Http
            | Some "https" -> Request_view.Https
            | Some _ | None -> scheme
          in
          match trust with
          | Trust_forwarded_host ->
              let host =
                match forwarded_host with
                | Some h when h <> "" -> h
                | Some _ | None -> host
              in
              Ok (forwarded_scheme, host)
          | Keep_host_proxies_only -> (
              match forwarded_host with
              | Some h when String.equal h host -> Ok (forwarded_scheme, host)
              | Some _ | None -> Ok (scheme, host))))

let same_origin trust request =
  match Request_view.header request "origin" with
  | Request_view.Absent | Request_view.One "" -> true
  | Request_view.Many -> false
  | Request_view.One origin -> (
      match public_origin trust request with
      | Error `Ambiguous -> false
      | Ok (scheme, host) ->
          String.equal
            (String.lowercase_ascii origin)
            (String.lowercase_ascii (scheme_name scheme ^ "://" ^ host)))
