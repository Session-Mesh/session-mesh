(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The remembered wake lines of claudewake (pure core of [wakestate.py]).

    One entry per incarnation [(name, created)]: the last line written for it. A
    lost or damaged state file is never read as "no line was written": the
    incarnations that exist now are put in doubt ({!doubted}). This module does
    no I/O. The caller reads the file (the three outcomes of [read_settings],
    {!stored}), tells the module whether the directory is private ({!classify}),
    and writes {!to_yojson} atomically when {!load} asks for it.

    Invariants: at most [max_tracked] entries after {!load}; every entry has a
    closed {!line_state}; [created]/[at] are finite. *)

val max_tracked : int
val state_file : string

type line_state = Sent | Confirmed | Unconfirmed
type incarnation = { name : string; created : float }
type entry = { id : string; at : float; state : line_state }
type directory = Private | Not_private

val classify :
  is_directory:bool -> owned_by_caller:bool -> mode:int -> directory
(** [Private] exactly for a real directory (not a link), owned by the caller,
    with no group or other permission bit. *)

type stored =
  | Missing  (** no such file *)
  | Unreadable
      (** unreadable, too large, not UTF-8 JSON, not an object, not a regular
          file *)
  | Object of Yojson.Safe.t  (** a parsed JSON object *)

type t

val empty : t

type save = Save | No_save

val load : now:Instant.t -> directory:directory -> stored -> t * save
(** The state of a previous run of the server, keeping every valid entry.
    - [directory = Not_private]: nothing is read, empty state, [No_save];
    - a missing or unreadable file, a non-list [lines], more than [max_tracked]
      entries, an invalid entry or a non-numeric [doubt_before] is damage:
      [doubt_before] becomes [now] (at least) and the result is [Save];
    - a [doubt_before] in the future is clamped to [now]. The ["version"] field
      is not checked (as in Python). *)

val doubted :
  t -> now:Instant.t -> directory:directory -> incarnation -> t * bool
(** Whether a line may have been written for this incarnation and then
    forgotten. First puts the live incarnations in doubt, once, when the
    directory stopped being private after a line was recorded; resets when it is
    private again. *)

val lines : t -> (incarnation * entry) list
(** In file order. *)

val doubt_before : t -> float option
val directory_lost : t -> bool

val to_yojson : t -> Yojson.Safe.t
(** [{"version":1,"lines":[...],"doubt_before"?}], what [_save] writes. *)

val empty_state_yojson : Yojson.Safe.t
(** What [initialize_state] creates. *)
