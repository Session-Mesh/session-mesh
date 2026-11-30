(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Python's reading of untyped JSON, for the modules that port Python code
    which walks a producer's or a host's reply with [dict.get].

    A node of the wrong type makes Python raise [AttributeError], [TypeError]
    or [KeyError]; those modules answer [reader-invalid] for all of them. The
    accessors here raise {!Shape} in the same places, and the readers catch it
    once, at their boundary. This is the only runtime-checked part of the
    modules; every refusal is a typed value (see {!Refusal}). *)

type json = Yojson.Safe.t

exception Shape
(** Python's [AttributeError], [TypeError] or [KeyError] on a value that is not
    the expected JSON type. *)

val equal : json -> json -> bool
(** Python's [==] on decoded JSON: numbers compare by value ([1 == 1.0]), a
    boolean is the integer 0 or 1 ([True == 1]), objects ignore the order of
    their keys, and values of different kinds are different. An integer and a
    float are compared by their exact values, never after rounding the integer
    to a double. *)

val compare_numbers : json -> json -> approx:float * float -> int
(** The order of two numbers: [approx] holds their double values; when those
    tie, the exact values decide (two distinct large integers are not equal). *)

val is_one : json -> bool
(** [equal v (`Int 1)]: the test of [schema_version != 1]. *)

val truthy : json -> bool
(** Python's truth: [null], [false], zero, and an empty string, array or
    object are false. *)

val get : json -> string -> json option
(** [dict.get key]: [None] when the key is missing. @raise Shape when the
    value is not an object. *)

val get_or_null : json -> string -> json
(** [dict.get key] as a value: [`Null] when missing. @raise Shape. *)

val get_obj_default : json -> string -> json
(** [dict.get(key, {})]: [`Assoc []] when the key is missing; the stored value
    otherwise, whatever it is. @raise Shape when the first value is not an
    object. *)

val is_object : json -> bool
val is_string : json -> bool

val string_member : json -> string -> string option
(** The member when it is a string. @raise Shape when the value is not an
    object. *)

val iterate : json -> json list
(** The elements Python's [for x in value] visits when each is then used with
    [dict.get]: an array's items; nothing for the empty object and the empty
    string. @raise Shape for any other value (iterating it fails, or yields
    keys and characters that have no [get]). *)

val has_key : json -> string -> bool
(** The key is present, even with a [null] value ([key in dict]). @raise Shape. *)

(** {1 Text} *)

val code_points : string -> int
(** The number of Unicode code points of valid UTF-8 text ([len] of a [str]). *)

val take_code_points : int -> string -> string
(** The first [n] code points ([s[:n]]). *)

val is_ascii_set : (char -> bool) -> min:int -> max:int -> string -> bool
(** [re.fullmatch("[set]{min,max}")] for a set of ASCII characters. *)

val wire : json -> string
(** [json.dumps(value, ensure_ascii=False, separators=(",", ":"))]. *)

val wire_string : string -> string
(** One JSON string, escaped as that call does ([\u00XX] in lower case for the
    control characters without a short form, DEL and non-ASCII kept). *)

val dumps_default : json -> string
(** [json.dumps(value)]: [", "] and [": "] separators, every non-ASCII
    character escaped ([\uXXXX], surrogate pairs above the BMP), as
    [aiohttp.web.json_response] writes. Non-finite floats are [NaN],
    [Infinity] and [-Infinity], as [allow_nan] writes them. *)

(** {1 Decoding} *)

type decode_error = Too_large | Invalid

val decode_unique : max_bytes:int -> string -> (json, decode_error) result
(** [json.loads(text, object_pairs_hook=pairs)] with the shared decoder
    ([Mesh_jsonl_value]): depth bounded, a duplicated key at any depth is
    [Invalid]. Escaped lone surrogates are read as U+FFFD. *)

val decode : max_bytes:int -> string -> (json, decode_error) result
(** [json.loads(text)]: the last of a duplicated key wins. *)

val contains_lone_surrogate : string -> bool
(** The text has an escaped lone surrogate ([\ud800] alone, or a low half
    without its high half): Python reads it into a [str] that cannot be
    encoded, the shared decoder replaces it. *)
