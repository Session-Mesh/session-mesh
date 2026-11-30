(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The demo scene language: bounded, closed and non-executable
    ([mesh-scene-v0]), with a bounded local state machine ([mesh-scene-v1]) and
    a host-owned gear ([mesh-scene-v2]). This is [demo_scene.validate] of the
    Python server, decoded once into a typed value.

    {b Invariants.} A {!t} can only come from {!of_stored}, {!empty} or
    {!make} (from a {!Revision.next} that {!Revision.advance} issued, i.e. after
    a compare-and-swap), and every value built from JSON has passed the same
    checks: exact key sets, text limits, node count and depth, state and
    choice counts, unique state ids, transitions to known states, and an
    encoded size of at most {!max_bytes}. The node, state and body types are
    private: they can be read, not built. What stays a runtime check: the node
    kinds a format allows ({!node} is one type for the three formats, so
    [Gear] is typeable in a static scene, and no decoder builds it there). *)

open Board_ids

val max_bytes : int
(** 64 KiB: the largest encoded scene. *)

type status = Info | Success | Warning | Danger

type node = private
  | Heading of string
  | Text of string
  | Badge of string
  | Shape of string
  | Divider
  | Gear of int  (** An angle in [0, 359]. *)
  | Disclosure of { summary : string; children : node list }
  | Checklist of string list
  | Progress of { label : string; value : int }
  | Metric of { label : string; value : string }
  | Status of { label : string; state : status }
  | Card of node list
  | Row of node list
  | Column of node list

type theme = Dark | Light
type choice = private { label : string; target : string }
type state = private { id : string; nodes : node list; choices : choice list }
type interactive_format = V1 | V2

type body = private
  | Static of { title : string; theme : theme; nodes : node list }  (** [mesh-scene-v0] *)
  | Interactive of { format : interactive_format; title : string; theme : theme; initial : string; states : state list }

type t = private { version : Revision.t; body : body }

type format = Mesh_scene_v0 | Mesh_scene_v1 | Mesh_scene_v2

val format : t -> format
val format_name : format -> string
val body_format : body -> format
val empty : t
(** [demo_scene.empty()]: version 0, title "Demo", dark, no node. *)

val make : Revision.next -> body -> t
(** The body is one a decoder built (they are the only source of values of the
    private {!body}). *)

val within_limit : t -> bool
(** [within_limit t]: the encoded scene is at most {!max_bytes}. {!make} does not check it: a successor revision can add a digit. *)

(** What a client proposes. The version it states is what it saw: it is never
    the version stored. *)
module Proposal : sig
  type seen = Seen of Revision.Expected.t | Beyond of string
  (** [Beyond digits]: a version too large to be any stored one (Python reads
      an integer of any size). It can only conflict. *)

  type t = private { seen : seen; body : body; json : Yojson.Safe.t }

  val to_json : t -> Yojson.Safe.t
  (** The checked scene, as [validate] returns it. *)
end

type error = Invalid | Too_large
(** [Invalid]: "Invalid demo scene". [Too_large]: "Demo scene too large". *)

val error_message : error -> string

val of_json : Yojson.Safe.t -> (Proposal.t, error) result
(** [demo_scene.validate] of a decoded JSON value. *)

(** A scene as a request body carried it: parsed, not yet checked. It is
    checked where [demo_scene.validate] was called, which for the routes is
    after the live-session test. *)
module Submitted : sig
  type t
  type refused = Body_too_large | Not_json

  val body_limit : int
  (** The body limit of the scene routes ({!max_bytes}). *)

  val of_body : string -> (t, refused) result
  (** Refused above {!body_limit} bytes, or when it is not UTF-8 JSON
      (Python answers 413 and 400 "Invalid demo scene"). A lone surrogate
      escape parses (as in Python) and fails {!validate}, where Python
      refuses it when it re-encodes the scene. *)

  val of_json : Yojson.Safe.t -> t
  val validate : t -> (Proposal.t, error) result
end

val of_stored : Yojson.Safe.t -> (t, unit) result
(** A scene read back from a store file: the same checks, and a version that is
    a non-negative integer of this program's range. *)

val to_json : t -> Yojson.Safe.t
(** Keys in the order [format, version, title, theme, nodes] ([initial],
    [states] for the interactive formats): Python keeps the order the client
    sent. *)

val to_string : t -> string
(** The compact text with non-ASCII kept ([ensure_ascii=False]). *)

val node_to_json : node -> Yojson.Safe.t

(** The text predicates of the language, exposed for the differential tests. *)
module Text : sig
  val plain : limit:int -> string -> bool
  (** [_text]: at most [limit] code points and no control character but LF
      and TAB. *)

  val runtime : limit:int -> string -> bool
  (** [_runtime_text]: at most [limit] bytes and no Cc, Cf, Zl, Zp. *)

  val nonblank : string -> bool
  (** [value.strip() != ""] with Python's definition of white space. *)
end
