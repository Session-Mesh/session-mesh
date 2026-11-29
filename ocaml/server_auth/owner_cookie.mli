(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The [mesh_auth] cookie of a request, read more strictly than aiohttp.

    aiohttp 3.14 reads the first [Cookie] header only, unquotes a quoted value,
    lets the last of two [mesh_auth] pairs win, and tolerates many malformed
    pairs. Every case where that leniency decides is refused here: a value is
    returned only when exactly one [mesh_auth] pair is unambiguous. Refusing
    only ever costs a browser a login; it never admits a request Python would
    refuse (checked against Python on fuzzed headers). *)

type t =
  | Absent  (** No [Cookie] header, or no [mesh_auth] pair in it. *)
  | Value of string  (** The one [mesh_auth] value. *)
  | Ambiguous
      (** Two [Cookie] headers, two [mesh_auth] pairs, a double quote or a
          backslash anywhere in the header, or a byte outside visible ASCII and
          space: no value is read. *)

val name : string
(** ["mesh_auth"]. *)

val find : Request_view.t -> t
(** {post} [Value v] only when the request has one [Cookie] header, made of
    visible ASCII, spaces and tabs, without ['"'] or ['\\'], whose
    [';']-separated pairs include exactly one whose name, trimmed, is
    [mesh_auth]; [v] is what follows its first ['='], trimmed of spaces and
    tabs. *)
