(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The only place raw JSON is inspected: shared helpers of the two decoding
    boundaries (the request frame and the stored file). Everything past them
    works on the typed domain. *)

type duplicates =
  | Refuse  (** A key twice in one object, at any depth, makes the text invalid. *)
  | Last_wins  (** The last of duplicated keys is kept, as Python's [json.loads] does. *)

type surrogates =
  | Refuse_lone
      (** A [\u] escape of U+D800 to U+DFFF that is not a high then low pair
          makes the text invalid: it names no character and cannot be encoded
          as UTF-8, so the former store refused it (and Python's UTF-8 encoding
          of a request fails on it). *)
  | Replace_lone
      (** It is read as U+FFFD, as {!Mesh_jsonl_value.decode} does: for the
          stored file, which Python wrote as UTF-8 and so never with one, where
          refusing would quarantine the whole store over one character. *)

val decode :
  Mesh_jsonl_value.limits -> duplicates -> surrogates -> string ->
  (Yojson.Safe.t, Mesh_jsonl_value.error) result
(** {!Mesh_jsonl_value.decode}, restricted to RFC 8259 text: the shared decoder
    also accepts unquoted object keys and [NaN] or [Infinity], which this
    refuses as [Invalid] (Python's [json.loads] refuses the former; the latter
    it reads, but the store then refused every non-finite number). *)

val strict_members : surrogates -> string -> int option
(** The number of object members in [text] if it is one RFC 8259 JSON value
    (surrounding whitespace allowed); [None] otherwise. *)

val number : Yojson.Safe.t -> float option
(** A JSON number as a float (integers of any size included); [None] for
    anything else, a boolean included. *)

val exact_object : string list -> Yojson.Safe.t -> (string -> Yojson.Safe.t) option
(** [exact_object keys json] is a lookup over the object if its keys are
    exactly [keys] (no more, no fewer); [None] otherwise. {!decode} has
    already refused or collapsed duplicated keys. *)
