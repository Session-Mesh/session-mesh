(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Incremental UTF-8 validation (RFC 3629), for text messages that arrive in
    fragments and frames that arrive in pieces: a byte that can no longer start
    or continue a valid sequence is refused at once, not at the end of the
    message (RFC 6455, section 8.1, "fail fast").

    Refused: overlong forms, surrogates (U+D800..U+DFFF), code points above
    U+10FFFF, stray continuation bytes, bytes C0, C1 and F5..FF. *)

type t
(** The state between two pieces: nothing pending, or a sequence started and the
    bytes it still needs. *)

val start : t

val feed : t -> string -> off:int -> len:int -> (t, [ `Invalid ]) result
(** {pre [0 <= off], [0 <= len], [off + len <= String.length s]}
    {post [Ok s'] when every byte read so far can still be part of valid
    UTF-8} *)

val complete : t -> bool
(** No sequence is left half read: the text fed so far is valid UTF-8. *)

val valid : string -> bool
(** [feed] of the whole string from {!start}, then {!complete}. *)
