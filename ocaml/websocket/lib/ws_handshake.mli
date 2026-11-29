(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The opening handshake of RFC 6455 (section 4.2), server side.

    {!check} returns a {!Client_key.t} only for a request that is a valid
    upgrade; the 101 response is built from that key, so a response cannot be
    written for a request that was not checked. No extension and no subprotocol
    is ever accepted: the response names neither, so a client that offered
    [permessage-deflate] does not get it (section 9.1). *)

module Client_key : sig
  type t
  (** A [Sec-WebSocket-Key]: 24 characters of padded standard base64 whose
      decoding is exactly 16 bytes. *)

  val of_header : string -> (t, [> `Invalid_key ]) result

  val accept : t -> string
  (** The [Sec-WebSocket-Accept] value: base64 of the SHA-1 of the key and the
      protocol's GUID. *)
end

type refusal =
  | Not_get
  | Not_http_1_1
  | No_websocket_upgrade
      (** no single [Upgrade] header equal to [websocket], case and surrounding
          blanks aside *)
  | No_connection_upgrade  (** no [upgrade] token in [Connection] *)
  | Unsupported_version
      (** [Sec-WebSocket-Version] absent, repeated or not 13 *)
  | Invalid_key  (** [Sec-WebSocket-Key] absent, repeated or malformed *)

val check :
  meth:Http.Method.t ->
  version:Http.Version.t ->
  Http.Header.t ->
  (Client_key.t, refusal) result
(** All the conditions of section 4.2.1 for this server, in that order. *)

val response_headers : Client_key.t -> (string * string) list
(** [Upgrade], [Connection] and [Sec-WebSocket-Accept], nothing else. *)
