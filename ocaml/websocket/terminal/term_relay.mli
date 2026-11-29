(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The terminal relay's translations, frame by frame, as [ws_term]'s
    [downstream] and its receive loop: what a PTY host frame becomes for the
    browser, and what a browser message becomes for the host. Pure: the caller
    does the input and output.

    Every browser text and host control payload is decoded once by
    {!Term_json.decode} and matched against closed schemas; a payload that does
    not match is dropped, never passed on. *)

(** What to send the browser for one host frame. *)
type downstream =
  | Binary of string  (** a [D] frame's bytes *)
  | Text of string
      (** [{t:"s"}] for a valid [S] frame when the browser follows the size and
          the attach is not limited; [{t:"input_ack"}] for a receipt of the
          bound acknowledged-input version *)
  | Skip  (** a frame the browser does not get *)
  | End  (** [X]: the session exited; close with 1000 *)

val downstream : Term_attach.binding -> Mesh_wire.frame -> downstream

type upstream = {
  forward : Mesh_wire.frame option;  (** to the PTY host *)
  reply : string option;  (** a text message back to the browser *)
  wake : bool;
      (** a clean release of the human-input lease: the server triggers the
          agent wakes ([app["agent_wakes"].trigger()]) *)
}

val binary : Term_attach.binding -> string -> upstream
(** A browser binary message: [D] without acknowledged input; with it, an [I]
    frame when the payload is 5..65540 bytes with a sequence number of
    1..2{^ 31}-1 in its first four bytes, otherwise
    [{"t":"input_rejected","reason":"invalid_frame"}] and nothing to the host
    (an acknowledged connection is never downgraded to [D]). *)

val text : Term_attach.binding -> string -> upstream
(** A browser text message: a resize ([R]) or a human-input lease change ([H])
    under [ws_term]'s conditions; anything else is dropped. *)

val python_int : Yojson.Safe.t -> int option
(** Python's [int()] of a decoded JSON value, for the resize dimensions: an
    integer as it is, a finite float truncated toward zero (within 2{^ 62}).
    Python also takes [true]/[false] (1/0) and numeric strings, and accepts
    integers of any size: refused here, the resize is dropped. *)
