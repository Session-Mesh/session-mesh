(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The signed [/view] capability, as [view.py] issues and checks it:

    {v
v2.<mode>.<exp>.<mac>
    mac = HMAC(VIEW_KEY, "view2\0<mode>\0<exp>\0<scope>")[:32 hex]
    VIEW_KEY = HMAC(master token, "session-mesh/view/v2")
    v}

    Only the capability's syntax, expiry and MAC are here. Which paths a
    directory capability reaches (depth, dot components, protected folders,
    resolved paths) stays with the [/view] handler and is not ported yet. *)

type mode = File | Directory

type t
(** A capability that parsed and had not expired when parsed. Its MAC is not
    checked yet: see {!covers}. *)

val parse : now:float -> string -> (t, [> `Forbidden | `Expired ]) result
(** [_parse_capability].
    {post} [Ok] for [v2.<f|d>.<exp>.<mac>] where [exp] is 1 to 12 ASCII digits
    without a leading zero, [mac] 32 lower-case hex digits, and [exp > now].
    {violators} any other text; an [exp] not after [now].
    {violates} [Error `Forbidden], or [Error `Expired] for the expiry (the 403
    with the "Link expired" text). Python's [\d] also takes non-ASCII digits
    (["19\u{0660}\u{0660}000000"] reads as 1900000000); they are refused here
    (stricter). *)

val mode : t -> mode
val expiry : t -> int

val mac : Master_token.t -> mode -> expiry:int -> scope:string -> string
(** [view._mac]: the 32 hex digits for a scope ([str(path)]). *)

val covers : Master_token.t -> t -> scope:string -> bool
(** Constant-time: the capability's MAC is the one for [scope] under its own
    mode and expiry. For a [File] capability [scope] is the requested path; for
    a [Directory] one the handler calls it for each candidate anchor and checks
    the anchor's reach itself. *)
