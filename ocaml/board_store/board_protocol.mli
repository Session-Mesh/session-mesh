(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The wire protocol of [mesh-history --board-store]: one newline-free JSON
    request in, one reply out. This module is the only decoder of requests and
    the only encoder of replies.

    Request: [{"version":1,"op":...}] with exactly the fields of the
    operation, as RFC 8259 JSON. An unknown or missing field, a key repeated
    in any object of the frame (the document included), and text that is not
    RFC 8259 JSON (an unquoted key, [NaN]) are a malformed frame.
    Reply: [{"version":1,"result":...}] or
    [{"version":1,"error":{"kind":"not_live"|"conflict"|"storage"|"value","message":...}}]. *)

type frame_error = Malformed_frame  (** Not a request of this protocol. *)

val handle :
  (module Board_store.BACKEND with type t = 'a) -> store:'a -> string -> (string, frame_error) result
(** Decode, run on the store, encode. *)

val handle_file : path:Board_ids.Store_path.t -> string -> (string, frame_error) result
(** [handle] on the real file store. *)
