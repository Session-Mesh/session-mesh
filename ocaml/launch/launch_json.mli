(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** JSON for the launch libraries: one strict decoder at the boundary, and an
    encoder that writes the bytes Python's [json.dumps] writes for the same
    value, so that a command line, a fingerprint or a settings file is byte for
    byte what [resumeargs.py], [launchplan.py] and [launchsettings.py] produce.

    {b Decoder.} RFC 8259, closed: whitespace is [' '], [\t], [\n], [\r] only;
    no comment, no [NaN]/[Infinity], no raw control character in a string, valid
    UTF-8 only. It refuses, where Python's [json.loads] accepts:
    - a duplicated object key ({!Duplicate_key}; Python keeps the last);
    - an escaped lone surrogate ({!Lone_surrogate}; Python builds a string that
      is not valid Unicode);
    - an integer outside OCaml's 63-bit range ({!Integer_too_large}; Python has
      big integers) and a number that overflows a float ({!Float_overflow};
      Python reads [inf]);
    - [NaN], [Infinity] and [-Infinity] ({!Non_finite});
    - nesting deeper than {!max_depth}. Callers list what that refusal changes
      for their input.

    Python raises on a text that is not JSON wherever the syntax error is, so
    {!Syntax} wins over every refusal above but {!Too_deep}: a duplicated key,
    a [NaN] or invalid UTF-8 in a string followed by a syntax error is
    {!Syntax}.

    {b Encoder.} [json.dumps] with [ensure_ascii] on or off, compact separators
    [(",", ":")] or [indent=2], and optional [sort_keys]. Floats are written as
    Python's [repr]. *)

type t =
  | Null
  | Bool of bool
  | Int of int
  | Float of float  (** Always finite. *)
  | String of string  (** Valid UTF-8. *)
  | List of t list
  | Object of (string * t) list
      (** Keys unique, in their order of first appearance (Python's [dict]). *)

type error =
  | Syntax of int  (** Not JSON at this byte offset. *)
  | Invalid_utf8
  | Duplicate_key of string
  | Lone_surrogate
  | Integer_too_large
  | Float_overflow
  | Non_finite  (** [NaN], [Infinity] or [-Infinity], which Python reads. *)
  | Too_deep

val max_depth : int
(** 512 nested arrays and objects; a scalar inside them adds no level. *)

val decode : string -> (t, error) result
(** Never raises. *)

val python_may_read : error -> bool
(** [true] when Python's [json.loads] may still return a value for a text the
    decoder refused: every error but {!Syntax} (Python's [json] has no other
    leniency than [NaN]/[Infinity]; an argv word with invalid UTF-8 reaches
    Python as surrogate escapes; [Too_deep] raises [RecursionError] there). A
    caller that would treat such a value as "not JSON" while Python reads it
    must refuse instead. *)

val error_message : error -> string

type layout =
  | Compact  (** [separators=(",", ":")]. *)
  | Indent2  (** [indent=2]: [",\n"] between items, [": "] after a key. *)

val encode : ?sort_keys:bool -> ensure_ascii:bool -> layout -> t -> string
(** [json.dumps(value, ensure_ascii=..., ...)]. [sort_keys] (default false)
    sorts by code point, as Python does. *)

val float_repr : float -> string
(** Python's [repr] of a finite float: the shortest digits that read back the
    same float (the closest such digits, which below a power of two are not
    always the closest decimal of that length), in positional notation for exponents [-4] to [15] and scientific
    notation ([1e+16], [1.5e-05]) otherwise. *)

val python_equal : t -> t -> bool
(** Python's [==] on the values [json.loads] would build: [1 == 1.0 == True],
    [0 == 0.0 == False], lists and objects element by element (objects as
    mappings: order does not matter). *)
