(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The HTTPS client of the push notifier: what [server.py]'s
    [aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15))] does for
    [webpush.send], one POST and its status, on [tls-eio].

    {b Trust.} The certificate chain is verified against the system's trust
    anchors ({!Ca_certs.authenticator}, read once at {!create}, as aiohttp
    builds its default SSL context once), and the name of the certificate
    against the URL's host. [SSL_CERT_FILE] replaces the system file, as it
    does for OpenSSL's default verify paths (Python's default context).
    [ca-certs] also reads [NIX_SSL_CERT_FILE] and adds [OCAML_EXTRA_CA_CERTS],
    which OpenSSL ignores: both are the server's own environment, which no
    route, session or page can change.

    {b One request.} Only [https] on port 443 (the only URLs
    {!Mesh_webpush.Webpush.Endpoint} builds); [Connection: close]; a redirect
    is a status like any other, never followed ([allow_redirects=False]); the
    whole exchange (resolution, connection, handshake, request, status line)
    is bounded by 15 s. Any failure is status 0, logged: what [webpush.send]
    answers for an exception of the client. *)

type t

val timeout_seconds : float
(** 15 s, aiohttp's [ClientTimeout(total=15)]. *)

val create :
  net:_ Eio.Net.t -> clock:_ Eio.Time.clock -> log:(string -> unit) -> t
(** Seeds TLS's random generator ([Mirage_crypto_rng_unix.use_default]) and
    reads the trust anchors. Without any, every {!post} answers 0 (aiohttp
    then fails each verification). *)

val post : t -> url:string -> headers:(string * string) list -> body:string -> int
(** The status of the answer; 0 when the service was not reached or the
    exchange failed. *)
