(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The few Python behaviours the History readers depend on, over UTF-8 strings:
    counting in code points, [str.split()] / [strip()] on Unicode whitespace,
    [splitlines()], [datetime.fromisoformat], and the truthiness and attribute
    rules of values read from JSON. *)

exception Bad_line
(** A line of a shape the reader does not expect (Python's [_BAD_LINE]
    exceptions: [AttributeError], [TypeError], [KeyError], ...). The line is
    skipped; what the reader changed before raising is kept, as in Python. *)

val is_space : int -> bool
(** [str.isspace] on one code point. *)

val words : string -> string list
(** [s.split()]. *)

val strip : string -> string
val lstrip : string -> string

val cp_length : string -> int
(** Number of code points. *)

val cp_prefix : string -> int -> string
(** [s[:n]]. *)

val clip : string -> int -> string
(** [history._clip]: whitespace collapsed to single spaces, cut to [n] code
    points with a final ellipsis when longer. *)

val splitlines : string -> string list
(** [str.splitlines()] (line boundaries of Python, not only newline). *)

val has_prefix : prefix:string -> string -> bool
val has_suffix : suffix:string -> string -> bool

val fromisoformat_timestamp : string -> float option
(** [datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()], [None] where
    Python raises. A value without an offset is local time. *)

(** {1 JSON values read the way Python reads them} *)

val get : Yojson.Safe.t -> string -> Yojson.Safe.t
(** [d.get(k)]: [`Null] when absent. @raise Bad_line when [d] is not an object. *)

val get_or : Yojson.Safe.t -> string -> Yojson.Safe.t -> Yojson.Safe.t
(** [d.get(k, default)]. *)

val has_key : Yojson.Safe.t -> string -> bool
(** [k in d]. @raise Bad_line when [d] is not an object. *)

val truthy : Yojson.Safe.t -> bool

val ( ||| ) : Yojson.Safe.t -> Yojson.Safe.t -> Yojson.Safe.t
(** [a or b]. *)

val str_exn : Yojson.Safe.t -> string
(** The string, @raise Bad_line otherwise. *)

val int_or_zero : Yojson.Safe.t -> int
(** [history._int]. *)

val num_or_zero : Yojson.Safe.t -> int
(** [x or 0] used as a count: an integer counts as itself, a float is truncated;
    any other truthy value raises [Bad_line] (Python raises at the addition). *)

val py_str : Yojson.Safe.t -> string
(** [str(value)] for the shapes a transcript holds. *)

val is_str : Yojson.Safe.t -> bool
