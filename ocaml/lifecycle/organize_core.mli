(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** How the owner organises mesh sessions ([organize.py]): labels, folders
    and order, kept in [mesh.json] and bound to each session's creation time.

    {v
    {"folders": ["projects", "notes"],
     "sessions": {"<name>": {"created": 1790..., "label": "...", "folder": "projects",
                             "bound_at": <when a carry bound it>}},
     "order": ["<name>", ...]}
    v}

    The document keeps what Python keeps: unknown top-level keys and unknown
    keys of an entry are written back; an entry that is not an object, or an
    order item that names no entry, stays until the next prune. *)

type json = Yojson.Safe.t

type data = {
  folders : string list;  (** Cleaned, non-empty, distinct. *)
  sessions : (string * json) list;  (** In file order; values as read. *)
  order : json list;  (** As read; strings naming entries once pruned. *)
  extra : (string * json) list;  (** Other top-level keys. *)
}

type loaded =
  | Fresh of data  (** No file. *)
  | Valid of data
  | Corrupt  (** Unreadable or not the expected shape: set it aside, start empty. *)

val load : [ `Missing | `Unreadable | `Text of string ] -> loaded
(** [_load] without its effect: labels, folder names and folders are cleaned
    on the way in. *)

val to_text : data -> string
val empty : data

(** The live sessions of one PTY-host list: name and creation time. *)
type live = (string * json) list

val forget_dead : data -> live -> read_at:float -> data
(** Drop the entries of sessions that ended or whose name was reused, and
    their place in the order. An entry bound by a carry after [read_at] is
    kept: the list may not show its session yet. *)

type meta = { label : json; folder : json; rank : int option }
type view = { view_folders : string list; view_sessions : (string * meta) list }

val view_of : data -> live -> view
val view_to_json : view -> json

type arrangement = { a_label : json; a_folder : json; a_rank : int option }

val arrangement : data -> name:string -> created:json -> arrangement option
val arrangement_to_json : arrangement -> json

val carry :
  data -> source:string * json -> target:string * json -> saved:json -> now:float -> data option
(** The data after giving [target] the label, folder and rank of [source],
    [None] when nothing is to be written (an arrangement already bound to
    [target], or nothing to carry). *)

(** {1 Operations} *)

type op =
  | Rename of { id : string; label : string; expected_created : json option }
  | Move of { id : string; folder : string option; shown : string list option; before : string option; expected_created : json option }
  | Folder_add of string
  | Folder_rename of { old_name : string; new_name : string }
  | Folder_remove of string
  | Folder_move of { name : string; before : string }

type error =
  | Not_an_object
  | Not_a_string of string  (** The key. *)
  | Not_a_number of string  (** The key. *)
  | Session_not_found
  | Session_changed
  | Unknown_folder of string
  | Empty_folder_name
  | Unknown_folder_or_empty
  | Folder_exists of string
  | Unknown_folder_plain
  | Unknown_operation of json

val error_message : error -> string
(** The user-facing text [organize.apply] raises. *)

type parsed
(** A request whose key types were checked; the operation is decided once the
    file is read (Python's order of checks). *)

val parse : json -> (parsed, error) result

type rename_event = { r_name : string; r_created : json; r_old : json; r_new : string }

val apply_op : data -> live -> parsed -> (data * rename_event option, error) result
(** On data already pruned with {!forget_dead}. *)

(** {1 Store} *)

module type STORE = sig
  type t

  val with_lock : t -> (unit -> 'a) -> 'a
  val read : t -> [ `Missing | `Unreadable | `Text of string ]

  val set_aside : t -> now:float -> unit
  (** Rename the file to [mesh.json.corrupt-<int now>]; failures ignored. *)

  val write : t -> string -> (unit, string) result
end

module type CLOCK = sig
  val now : unit -> float
end

module Make (S : STORE) (C : CLOCK) : sig
  val carry_grace : float

  val view : S.t -> ?prune:bool -> ?read_at:float -> live -> (view, string) result
  val arrangement : S.t -> name:string -> created:json -> arrangement option
  val carry : S.t -> source:string * json -> target:string * json -> saved:json -> (unit, string) result

  val apply :
    S.t ->
    json ->
    live ->
    ( view * rename_event option,
      [ `Refused of error | `Write_failed of string | `View_failed of rename_event option * string ] )
    result
  (** [organize.apply]: the rename event is the caller's to record (as
      [fsutil.conversation_optional] does), after the write.
      [`Write_failed]: the change was not saved. [`View_failed]: the change
      and its event were saved, then the final {!view}'s pruning write
      failed; Python has recorded the event by then and raises, so the
      caller records the event and reports the failure. *)
end
