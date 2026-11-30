(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The OpenCode reader of [history.py] ([_oc_*]): conversations kept in a
    SQLite store that is opened read-only. The reading rules (what is a settled
    message, when a cursor still stands, which row wins) are here; the SQLite
    access is the {!STORE} the caller supplies, so the rules run against a test
    double. A SQLite implementation of {!STORE} is not part of this library. *)

open Mesh_history_state

type sql =
  | Null
  | Int of int
  | Float of float
  | Text of string
  | Blob of string

exception Sql_error
(** Any SQLite failure ([sqlite3.Error]). *)

type raw_message = {
  rowid : int;
  id : string;
  typ : string option;  (** the [type] column of 2.x rows. *)
  data : string;  (** the JSON text of the row. *)
  parts : unit -> string list;
      (** 1.x: the JSON text of the message's parts, in order. *)
}

type table = Session_v2 | Session_v1

module type STORE = sig
  type t

  val open_ : unit -> t option
  (** [_oc_open]: [None] when the store is absent or cannot be opened. *)

  val file_exists : unit -> bool
  val close : t -> unit

  val session_rows : t -> table -> sql list list option
  (** The rows [(id, directory, title, version, time_created, time_updated)] of
      the root conversations of a table; [None] when the table lacks the
      columns [id], [directory], [time_updated]. @raise Sql_error *)

  val has_session_messages : t -> sid:string -> bool
  (** The 2.x table [session_message] exists and holds a row of [sid]. *)

  val has_table : t -> kind:oc_kind -> bool
  val row_id : t -> kind:oc_kind -> sid:string -> rowid:int -> string option
  val count_upto : t -> kind:oc_kind -> sid:string -> rowid:int -> int

  val messages :
    t ->
    kind:oc_kind ->
    sid:string ->
    after:int ->
    upto:int option ->
    raw_message list
  (** Rows with [after < rowid <= upto], by rowid. @raise Sql_error *)

  val search : t -> string -> cancelled:(unit -> bool) -> string list
  (** The ids of the conversations whose messages or title contain the text,
      literally and case-insensitively; at most 20 seconds. *)
end

type row = {
  sid : string;
  cwd : string;
  title : string;
  version : string;
  created : float option;
  updated : float option;
  key : Stamp.t;
}

val typed_row : sql list -> row option
(** [_oc_typed], with the id check [ses_[0-9A-Za-z]{8,60}]. *)

val settle_seconds : float
(** 20: the idle time after which a conversation's newest message is complete.
*)

val base0 : oc_base

val fold :
  oc_base ->
  (string option * string list * (int * int * int * int) * string option) list ->
  oc_base
(** [_oc_fold] over [(role, texts, usage, model)]; the input is not changed. *)

type message = {
  m_rowid : int;
  m_id : string;
  role : string option;
  texts : string list;
  usage : int * int * int * int;
  model : string option;
}

module Make (S : STORE) : sig
  val messages :
    S.t ->
    kind:oc_kind ->
    sid:string ->
    after:int ->
    upto:int option ->
    message list
  (** [_oc_iter]. *)

  val state :
    S.t -> table -> row -> oc_cursor option -> now:float -> state * oc_cursor
  (** [_oc_state]. *)

  val rows : S.t -> (string * (table * row)) list
  (** [_oc_rows], by id. @raise Sql_error *)

  val sync :
    now:float ->
    known:(string * entry) list ->
    broken:(string, Stamp.t) Hashtbl.t ->
    seen:(string, unit) Hashtbl.t ->
    put:(string -> entry -> unit) ->
    rand:(unit -> int) ->
    bool
  (** [_oc_sync]: bring the entries ["opencode:<id>"] up to date;
      [put key entry] publishes one. [true] when one changed. *)

  val search :
    string -> cancelled:(unit -> bool) -> known:(string -> bool) -> string list
  (** [search_db]: ["opencode:<id>"] of the matches that are indexed, sorted. *)
end
