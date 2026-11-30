(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Python's [json.dumps] text for a Yojson tree, so that the files and
    responses of the demo scenes are the same bytes whichever program wrote
    them. *)

val float_repr : float -> string
(** Python's [repr] of a finite float: the shortest digits that read back, in
    fixed notation for a decimal point position in [-3, 16] and in exponent
    notation otherwise ([1e+16], [1.5e-05], [0.0], [-0.0]). *)

val to_string : ascii:bool -> Yojson.Safe.t -> string
(** Compact separators. [ascii:true] is the default of [json.dumps] (every
    non-ASCII scalar escaped, pairs for those above U+FFFF); [ascii:false] is
    [ensure_ascii=False]. A non-finite float is written as Python does
    ([NaN], [Infinity]); the demo scenes never hold one. *)

val strip_bom : string -> string
(** The text without a leading UTF-8 byte order mark, which [json.loads] of
    bytes accepts. *)
