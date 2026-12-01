(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The command line of [mesh-rename], read as the [argparse] of Python 3.12
    (the version of the bundles) reads it: the parser of [bin/mesh-rename]
    ported option by option, for its five arguments only ([-h], [-s/--session],
    [--clear], [--folder], and the positional [name ...]).

    What it keeps of [argparse]: abbreviations of long options, [--opt=value],
    [-sVALUE], chained short flags, the [--] separator (and where it is
    allowed), a positional taken once and not after an option, negative-number
    looking words as positionals, the first error or the help request ending the
    parse, and [unrecognized arguments] at the end. Wrapping of the help text
    follows an 80-column terminal. *)

type t = {
  names : string list;  (** The words of the new name. *)
  session : string option;
  clear : bool;
  folder : string option;
}

type outcome =
  | Parsed of t
  | Help  (** [-h] was met: print {!help} on standard output, exit 0. *)
  | Usage_error of string
      (** The message after [mesh-rename: error: ]: print {!usage} and it on
          standard error, exit 2. *)

val parse : string list -> outcome
(** The arguments after the program name. *)

val usage : string
(** The usage line, with its newline. *)

val help : string
(** What [-h] prints: usage, description and the options. *)
