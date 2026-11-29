(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Server side of RFC 6455 framing, bounded (design spike, not wired).

    Client frames must be masked; control frames must be final and carry at most
    125 bytes; reserved bits must be zero; a message (all its fragments) is
    bounded by [max_message]. A violation is returned with the close code the
    server sends before dropping the connection. *)

val accept_key : string -> string
(** [Sec-WebSocket-Accept] for a client's [Sec-WebSocket-Key]. *)

val valid_client_key : string -> bool
(** The key is base64 of exactly 16 bytes. *)

type message =
  | Text of string
  | Binary of string
  | Close  (** the client's code and reason are not used by the relay *)
  | Ping of string
  | Pong of string

val read_message :
  max_message:int ->
  Eio.Buf_read.t ->
  (message, [ `End_of_input | `Violation of Web_types.Close_code.t ]) result
(** Next complete message from a client. *)

val encode_frame : opcode:int -> string -> string
(** One final, unmasked server frame. *)

val encode_close : Web_types.Close_code.t -> string

val encode_client_frame : opcode:int -> mask:string -> string -> string
(** One final, masked client frame; for tests only. *)
