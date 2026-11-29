(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The browser-facing origin of this server and the [Origin] check, as
    [public_origin] and [same_origin] in [server.py]. *)

type proxy_trust =
  | Keep_host_proxies_only
      (** Default: [X-Forwarded-Proto] counts only from a loopback peer whose
          [X-Forwarded-Host] repeats [Host] ([tailscale serve]). *)
  | Trust_forwarded_host
      (** [MESH_TRUST_PROXY=1]: from a loopback peer, [X-Forwarded-Host]
          replaces [Host] too. *)

val public_origin :
  proxy_trust ->
  Request_view.t ->
  (Request_view.scheme * string, [> `Ambiguous ]) result
(** {post} [(scheme, host)] as the browser used it, as far as the request
    proves it: from a remote peer, the connection's scheme and [Host]; from a
    loopback peer, the forwarded scheme ([http] or [https] only) when the
    forwarded host is [Host] or [Trust_forwarded_host] is set (then the
    forwarded host, when non-empty, replaces [Host]).
    {violators} a loopback peer sending [X-Forwarded-Host] or
    [X-Forwarded-Proto] twice.
    {violates} [Error `Ambiguous]; Python reads the first (stricter). *)

val same_origin : proxy_trust -> Request_view.t -> bool
(** {post} true when there is no [Origin] header or it is empty, or when it
    equals [<scheme>://<host>] of {!public_origin} ignoring ASCII case.
    {violators} two [Origin] headers; an ambiguous {!public_origin}.
    {violates} false (Python reads the first [Origin]): stricter. Python
    lower-cases with Unicode rules; ASCII-only folding never makes two origins
    equal that Python's folding keeps apart. *)
