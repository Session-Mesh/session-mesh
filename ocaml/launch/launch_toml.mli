(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** TOML as Python's [tomllib] (3.11 to 3.14, TOML 1.0) reads it, for the
    Codex [-c key=value] overrides of [agentmcp.py]: the same documents are
    accepted and refused, and give equal values.

    Two limits are not [tomllib]'s and are reported apart ({!Unsupported}),
    so that a caller can fall back to the conservative reading:
    - an integer outside OCaml's 63-bit range (Python has big integers);
    - nesting deeper than 100 arrays or inline tables, or a key of more than
      1000 parts (Python raises [RecursionError] somewhere around there, not
      a decode error). *)

type offset = Utc | Offset of int  (** Minutes east of UTC. *)

type date = { year : int; month : int; day : int }
type time = { hour : int; minute : int; second : int; micro : int }

type t =
  | String of string
  | Int of int
  | Float of float
  | Bool of bool
  | Datetime of date * time * offset option
  | Date of date
  | Time of time
  | Array of t list
  | Table of (string * t) list  (** In insertion order, keys unique. *)

type error =
  | Invalid  (** [tomllib.TOMLDecodeError]. *)
  | Unsupported  (** One of the limits above. *)

val loads : string -> ((string * t) list, error) result
(** [tomllib.loads]: the document's root table. *)

val inline : t -> string
(** [agentmcp._toml_inline]: one inline TOML value (strings as
    [json.dumps(ensure_ascii=False)] with [\x7f] escaped, floats as [repr],
    dates and times as [isoformat()]). *)
