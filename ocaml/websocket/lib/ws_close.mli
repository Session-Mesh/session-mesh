(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** WebSocket close codes (RFC 6455, section 7.4).

    What the server sends is a closed variant, each code with its fixed reason,
    so a close frame the server writes always has a registered code and a reason
    of at most 123 bytes of UTF-8. What a client sends is checked once by
    {!of_payload}. *)

type t =
  | Normal  (** 1000, no reason *)
  | Going_away  (** 1001 *)
  | Protocol_error  (** 1002 *)
  | Invalid_payload  (** 1007: text or close reason that is not UTF-8 *)
  | Policy_logout  (** 1008, reason ["logout"]: the cookie was revoked *)
  | Message_too_big  (** 1009 *)
  | Internal_error  (** 1011 *)
  | Restart  (** 1012, reason ["restart"]: the server is stopping *)

val to_int : t -> int
val reason : t -> string

val payload : t -> string
(** The close frame's payload: the code in network order, then the reason. *)

(** A close frame received from a client, its payload checked. *)
type received =
  | No_status  (** empty payload *)
  | Status of { code : int; reason : string }
      (** {invariant [code] is 1000..1003, 1007..1014 or 3000..4999; [reason]
          is UTF-8 of at most 123 bytes} *)

val of_payload : string -> (received, t) result
(** {post [Error Protocol_error] for a payload of one byte or a code that may
    not be sent (below 1000, 1004..1006, 1015..2999, 5000 and above), or a
    payload of more than 125 bytes (the bound of a control frame, which the
    frame reader also checks from the header); [Error Invalid_payload] for a
    reason that is not UTF-8.} *)
