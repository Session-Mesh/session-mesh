(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Frames read from a stream in pieces: the bytes arrive as the socket gives
    them, and complete frames come out in order. Pure; the bound of each frame
    kind is checked as soon as its header is complete, before its payload is
    buffered. *)

type t

val create : unit -> t
val add : t -> string -> unit

type next =
  | Frame of Pty_host.kind * string
  | Need_more
  | Oversize of { kind : char; declared : int }
      (** A header declaring more than the kind's bound: a broken or hostile
          peer ([ConnectionError] in the script). The buffer is not usable
          afterwards. *)

val next : t -> next

val pending : t -> int
(** Bytes held that are not yet a whole frame (non-zero at end of stream: the
    connection closed halfway through a frame). *)
