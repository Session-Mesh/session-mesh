(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** JSON for the G5 routes. Bodies the owner's browser sends are read as
    Python's [json.loads] reads them ({!decode}: the last value of a repeated
    key); the helper's envelopes are read as [_accounts_unique_keys] reads them
    ({!decode_unique}: a repeated key at any depth is a refusal). Both go
    through the shared bounded decoder {!Mesh_jsonl_value}; nothing here
    recognises JSON syntax itself. *)

type tree = Yojson.Safe.t

val decode : string -> tree option
(** [json.loads(text)] on valid UTF-8; [None] where Python raises ([ValueError])
    or where the shared decoder refuses (text over 1 MiB, nesting over 128).
    Never raises. *)

val decode_unique : string -> tree option
(** [json.loads(text, object_pairs_hook=_accounts_unique_keys)]: [None] when an
    object repeats a key, at any depth. The text is bytes, as the helper wrote
    them: one leading UTF-8 byte order mark is dropped, as [json.loads] on bytes
    does. Bytes in UTF-16 or UTF-32, which [json.loads] also detects, are
    refused here. *)

val dumps : tree -> string
(** [json.dumps(value)]: [", "] and [": "] separators, non-ASCII escaped. Floats
    are written with the shortest of 15 to 17 significant digits that read back
    (Python's [repr] for the values these routes carry). *)

val is_int : tree -> bool
(** [type(x) is int]: a JSON integer of any size, never a boolean or float. *)

val is_nonneg_int : tree -> bool
(** [type(x) is int and x >= 0]. *)

val equals_int : int -> tree -> bool
(** [type(x) is int and x == n]. *)

val keys : (string * tree) list -> string list
(** Sorted keys: [set(d)] compared as a set, in a canonical order. *)

val has_exact_keys : (string * tree) list -> string list -> bool
(** [set(d) == {...}]. *)

val py_len : string -> int
(** [len(str)]: the code points of valid UTF-8. *)
