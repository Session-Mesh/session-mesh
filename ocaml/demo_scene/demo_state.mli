(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What the two demo files hold, as typed values, and their text: the
    scenes of the former single-scene storage ([demo-scenes.json]) and the
    named-demo catalogs ([demo-catalogs.json]). The decoders are the
    [_load] and [_load_catalog] of [demo_scene.py]; the encoders write what
    [json.dumps(state, ensure_ascii=False, separators=(",", ":"))] writes. *)

open Board_ids

val max_store_bytes : int
(** 8 MiB: the largest file. *)

val max_scenes : int
val max_demos_per_session : int
val max_catalogs : int

type file = Scenes_file | Catalog_file

(** Why storage could not be used; {!message} is the text the server returns
    with a 503. *)
type storage_failure =
  | Not_private  (** A directory, lock or file that is not private (mode, owner, links). *)
  | Unavailable  (** The directory, lock or a file could not be reached. *)
  | Too_big of file
  | Unreadable of file
  | Invalid_storage  (** A file that does not hold a valid state (scenes, or the entries of a catalog). *)
  | Invalid_catalog  (** A catalog file that is not of the right shape at its top level. *)
  | Save_failed of file

val message : storage_failure -> string

module Demo_id : sig
  type t
  (** A named demo: 32 lowercase hexadecimal characters. *)

  val of_string : string -> t option
  val to_string : t -> string
  val equal : t -> t -> bool

  val random : unit -> t
  (** The hexadecimal form of a random (version 4) UUID, from the system's
      random source. *)
end

module History : sig
  type t
  (** The revisions of one scene or demo, oldest first: one to {!limit}, each
      version the previous one plus one. *)

  val limit : int
  val of_list : first_is_one:bool -> Demo_scene.t list -> t option
  (** [first_is_one]: the history of a named demo starts at revision 1 (the
      single scene's starts wherever it does, normally at the empty
      revision 0). *)

  val to_list : t -> Demo_scene.t list
  val length : t -> int
  val latest : t -> Demo_scene.t
  val find : t -> Revision.t -> Demo_scene.t option
  val versions : t -> Revision.t list

  val append : t -> Demo_scene.t -> (t, [ `Full | `Not_next ]) result
  (** At most {!limit}; the scene must be the latest's successor. *)
end

type key
(** The [json.dumps([name, float(created)])] key of an incarnation. *)

val key : Name.t -> Created.t -> key
val key_string : key -> string

type scene_entry = { name : Name.t; created : Created.t; history : History.t }
type catalog_entry = { name : Name.t; created : Created.t; demos : (Demo_id.t * History.t) list }

module Scenes : sig
  type t
  (** In insertion order, one entry per key, at most {!max_scenes}. *)

  val empty : t
  val find : t -> key -> scene_entry option
  val mem : t -> key -> bool
  val count : t -> int
  val set : t -> key -> scene_entry -> t
  val remove : t -> key -> t
  val to_list : t -> (key * scene_entry) list
  val decode : string -> (t, storage_failure) result
  val encode : t -> string
end

module Catalogs : sig
  type t
  (** In insertion order; each catalog holds one to {!max_demos_per_session} demos. *)

  val empty : t
  val find : t -> key -> catalog_entry option
  val count : t -> int
  val set : t -> key -> catalog_entry -> t
  val remove : t -> key -> t
  val to_list : t -> (key * catalog_entry) list
  val decode : string -> (t, storage_failure) result
  val encode : t -> string
end
