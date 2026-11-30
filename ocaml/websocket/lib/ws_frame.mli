(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** RFC 6455 framing for the server side, without input or output: a decoder fed
    with bytes as they arrive, in pieces of any size, and server frames encoded
    whole.

    {b Decoder rules} (each refusal ends the decoder with the close code the
    server sends):
    - reserved bits set (no extension is negotiated), an unknown opcode, an
      unmasked frame, a control frame that is fragmented or longer than 125
      bytes, a continuation without a message started, a new data message inside
      a fragmented one, a length not in its shortest encoding, a 64-bit length
      with its most significant bit set (aiohttp answers 1009), a close payload
      of one byte or with a code that may not be sent (refused as soon as its
      two bytes arrive): [Protocol_error] (1002);
    - a text message, or a close reason, that is not UTF-8: [Invalid_payload]
      (1007), as soon as the first byte that cannot be valid arrives, even in
      the middle of a frame;
    - a data frame whose declared length would take the message beyond
      [max_message]: [Message_too_big] (1009), from its header, before any of
      its payload is buffered. A 64-bit length from 2^62 (beyond OCaml's int)
      to 2^63 - 1 is 1009 too, as aiohttp answers.

    Control frames between the fragments of a message are delivered at once, the
    message keeps assembling. Memory held: the bytes of the current message (at
    most [max_message]), one control payload (at most 125) and at most 14 header
    bytes. *)

type message =
  | Text of string  (** {invariant UTF-8} *)
  | Binary of string
  | Ping of string  (** {invariant at most 125 bytes} *)
  | Pong of string
  | Close of Ws_close.received

type event =
  | Message of message
  | Failed of Ws_close.t
      (** The connection must be closed with this code; the decoder ignores any
          later input. *)

type decoder

val decoder : max_message:int -> decoder
(** {pre [max_message >= 0]} *)

val feed : decoder -> string -> off:int -> len:int -> event list
(** The events completed by these bytes, in order; at most one [Failed], last.
    {pre [0 <= off], [0 <= len], [off + len <= String.length s]} *)

val failed : decoder -> bool

(** A frame the server sends, checked when built and encoded whole: one final,
    unmasked frame, so it is appended to the output in one piece. The index says
    what the frame is for: an application sends [data] frames only; ping, pong
    and close frames belong to the connection ({!Ws_conn}). *)
module Out : sig
  type data
  type control
  type closing
  type 'k t

  val text : string -> (data t, [ `Invalid_utf8 ]) result
  val binary : string -> data t
  val ping : string -> (control t, [ `Too_long ]) result
  val pong : string -> (control t, [ `Too_long ]) result
  val close : Ws_close.t -> closing t

  val bytes : _ t -> string
  (** The complete frame: header and payload. *)

  val length : _ t -> int
end
