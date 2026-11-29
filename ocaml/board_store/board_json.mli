(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The only place raw JSON is inspected: shared helpers of the two decoding
    boundaries (the request frame and the stored file). Everything past them
    works on the typed domain. *)

val number : Yojson.Safe.t -> float option
(** A JSON number as a float (integers of any size included); [None] for
    anything else, a boolean included. *)

val exact_object : string list -> Yojson.Safe.t -> (string -> Yojson.Safe.t) option
(** [exact_object keys json] is a lookup over the object if its keys are
    exactly [keys] (no more, no fewer); [None] otherwise. Duplicate keys were
    already collapsed by the bounded decoder. *)
