(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The values of the History index: agents, parse states and index entries,
    with the JSON forms of the cache file ([history.json], version 5) that the
    Python index wrote, so that either index can read the other's cache. *)

module Agent : sig
  type t = Claude | Codex | Pi | Opencode | Gemini | Agy | Copilot | Vibe

  val all : t list
  (** [history.AGENTS], in its order. *)

  val to_string : t -> string
  val of_string : string -> t option

  val deletable : t -> bool
  (** [history.DELETABLE]: claude, codex, pi, gemini. *)

  val fingerprinted : t -> bool
  (** [history._FINGERPRINTED]: agy. *)
end

module Epoch : sig
  type t
  (** A lineage token: an integer with bit 61 set (the counters of older caches
      are below it, so they never equal one). Only {!fresh} and {!of_int} build
      one. *)

  val fresh : (unit -> int) -> t
  (** [fresh bits60] with [bits60 ()] a random 60-bit integer. *)

  val of_int : int -> t option
  (** [None] below the minimum: a counter of an older cache. *)

  val to_int : t -> int
end

module Stamp : sig
  type t =
    | Ns of int  (** [st_mtime_ns] of a file. *)
    | Num of float  (** An OpenCode row's [time_updated]. *)
    | Repr of string  (** The repr of a date that is not a number. *)

  val equal : t -> t -> bool
  (** Numbers compare by value, as Python's [==]. *)

  val to_json : t -> Yojson.Safe.t
  val of_json : Yojson.Safe.t -> t option
end

type oc_base = {
  b_n_user : int;
  b_n_assistant : int;
  b_tin : int;
  b_tout : int;
  b_tcr : int;
  b_tcw : int;
  b_models : string list;
  b_first : string;
  b_last_user : string;
  b_last_assistant : string;
}
(** The settled prefix of an OpenCode conversation (the figures its messages add
    up to). *)

type oc_kind = V1 | V2

type oc_cursor = {
  kind : oc_kind;
  cur : int;  (** rowid of the last settled message. *)
  cid : string;  (** its id. *)
  n : int;  (** how many settled messages. *)
  base : oc_base;
  oc_epoch : int;  (** counts the full re-reads. *)
  is_open : bool;  (** the newest message is not settled. *)
}

type inc =
  | Hashes of string list
      (** Vibe: digests of the chunks read; every other line agent holds
          [Hashes []]. *)
  | Oc of oc_cursor

type state = {
  agent : Agent.t;
  mutable id : string option;
  mutable cwd : string;
  mutable branch : string;
  mutable version : string;
  mutable title : string;
  mutable name : string;
  mutable recap : string;
  mutable summary : string;
  mutable first : string;
  mutable last_user : string;
  mutable last_assistant : string;
  mutable started : float option;
  mutable updated : float option;
  mutable n_user : int;
  mutable n_assistant : int;
  mutable models : string list;
  mutable tin : int;
  mutable tout : int;
  mutable tcr : int;
  mutable tcw : int;
  mutable web : int;
  mutable sub : bool;
  mutable source : string;
  mutable ids : (Yojson.Safe.t * Yojson.Safe.t list) list;
      (** [_ids]: recent message ids and the usage counted for each. *)
  mutable codex_messages : (string * string * string) list option;
      (** [_codex_messages]: (source, role, sha256) pairs awaiting their twin.
      *)
  mutable bytes : int option;
}

val new_state : Agent.t -> state
val copy_state : state -> state

type entry = {
  stamp : Stamp.t;
  size : int;
  offset : int;
  s : state;
  inc : inc;
  epoch : Epoch.t;
  ino : int option;
  fp : string option;
  g : int;  (** generation of the last change; 0 until published. *)
}

val entry_to_json : entry -> Yojson.Safe.t

val entry_of_json :
  fresh_epoch:(unit -> Epoch.t) -> Yojson.Safe.t -> entry option
(** [None] when the shape is not an entry's. An epoch that is not a lineage
    token is replaced by [fresh_epoch ()] (as [_load_cache]). *)

val state_to_json : state -> Yojson.Safe.t
val state_of_json : Yojson.Safe.t -> state option

val cache_version : int
(** [CACHE_VERSION], 5. *)

val summary_max : int
(** [SUMMARY_MAX], 20000 (code points). *)
