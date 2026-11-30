(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The Python semantics server.py applies to the JSON values the PTY host
    answers (listing items, acknowledgements). The host is trusted but its
    replies are not validated as a whole by the Python: each call site reads
    the fields it needs, compares them with Python's [==], and fails with a
    Python exception (an [AttributeError], a [KeyError]) on a value of another
    shape. These helpers reproduce exactly that, so that the OCaml code takes
    the same branch on every reply. *)

type t = Yojson.Safe.t

exception Crash of string
(** A Python exception that is not an HTTP one ([TypeError], [KeyError],
    [AttributeError]): the callers turn it into [G7b_error.Crash]. *)

val eq : t -> t -> bool
(** Python's [==] on decoded JSON: [True == 1 == 1.0], dicts by key set and
    values, lists element-wise. *)

val get : t -> string -> t option
(** [d.get(k)] on a dict (the last duplicate wins, as [json.loads]); raises
    [Crash] on anything else. A JSON [null] value is [Some `Null]. *)

val get_or_null : t -> string -> t
(** [d.get(k)] where a missing key and [null] read the same ([None]). *)

val item : t -> string -> t
(** [d[k]]: raises [Crash] (a [KeyError]) when missing. *)

val is_dict : t -> bool
val is_list : t -> bool
val truthy : t -> bool

val is_true : t -> bool
(** [v is True]. *)

val is_false : t -> bool
(** [v is False]. *)

val finite_number : t -> bool
(** [_finite_number]: an int or a finite float, never a bool. *)

val exact_ack : t -> bool -> bool
(** [_exact_host_ack]: a dict whose only key is [ok], holding exactly the
    bool. *)

val ok_true : t -> bool
(** [reply == {"ok": True}] (Python equality: [{"ok": 1}] passes too). *)

val list_items : t -> t list
(** Iterating a reply that should be a list: raises [Crash] when it is not. *)

val string_opt : t option -> string option
val meta : t -> t
(** [(item.get("meta") or {})]. *)

val assoc : (string * t) list -> t
val shlex_quote : string -> string
val shlex_join : string list -> string

val to_str : t -> string
(** [str(v)] of a number, a bool, [None] or a string (Python's float repr). *)
