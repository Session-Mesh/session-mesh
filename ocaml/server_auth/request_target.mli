(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The request target in origin form, with its path decoded once.

    Authentication compares the decoded path, as [auth_mw] compares aiohttp's
    [request.path]: [/%6Cogin] is [/login], [/api/board/%40self] is
    [/api/board/@self]. A path that yarl would keep partly encoded, or decode to
    a control character, is refused here instead: the request never reaches a
    credential check. *)

type t

val parse : string -> (t, [> `Bad_target ]) result
(** {pre} the request-target of the request line, as received.
    {post} [Ok] when the target starts with ['/'], holds only visible ASCII
    (0x21 to 0x7E) and no ['#'], every ['%'] begins a two-digit hexadecimal
    escape, and the decoded path is valid UTF-8 without a control character
    (below 0x20, or 0x7F). The path is everything before the first ['?'],
    decoded; no dot segment is removed and no slash merged, as yarl does not.
    {violators} the absolute form ([http://host/x]), the asterisk form, a raw
    byte outside visible ASCII, ["%zz"] or a lone ["%"], an escape decoding to
    a control character or to invalid UTF-8.
    {violates} [Error `Bad_target]. aiohttp accepts several of these (it keeps
    [%zz] and [%e9] encoded, and decodes [%00]); refusing them is stricter. *)

val decode : string -> (string * string, [> `Bad_target ]) result
(** A percent-encoded path, decoded, and its {!path_safe} form; [Error] for an
    escape that is not two hexadecimal digits. *)

val path : t -> string
(** The decoded path, [request.path]. *)

val path_safe : t -> string
(** The decoded path with every ['/'] and ['%'] that came from an escape
    written back as ["%2F"] and ["%25"]: yarl's [path_safe], which aiohttp's
    resolver matches routes on. An encoded slash is never a separator here. *)

val raw : t -> string
(** The target exactly as received. *)

val query : t -> string option
(** What follows the first ['?'], still encoded; [None] without ['?']. *)
