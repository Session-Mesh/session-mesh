(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The values the Claude wake port passes around, as types that cannot hold an
    invalid value. Each constructor is the only place its check happens. *)

module Abs_path : sig
  type t
  (** An absolute path with no NUL byte. [of_string] does not touch the disk. *)

  val of_string : string -> t option
  val to_string : t -> string

  val concat : t -> string -> t option
  (** [concat dir name] as [pathlib.Path(dir) / name]; [None] unless [name] is
      one component: not empty, [.] or [..], without a slash or a NUL byte. The
      result is therefore absolute and without NUL. *)

  val normalize : t -> t
  (** [str(pathlib.Path(t))]: repeated slashes and [.] components dropped, no
      trailing slash, a leading [//] kept. *)

  val equal : t -> t -> bool
end

module Nonce : sig
  type t
  (** The 32 lowercase hexadecimal digits of an incarnation's nonce. *)

  val of_string : string -> t option
  val to_string : t -> string
end

module Dir : sig
  type private_dir
  type 'state t

  val check : Abs_path.t -> private_dir t option
  (** [lstat] of the directory itself, in its [Path] form ({!Abs_path.normalize}:
      no trailing slash or [.] to follow a final link), which is the path
      returned: not a link, owned by this user, no group
      or other permission. Its parents are not checked, as in Python's
      [wakestate.private_directory]: a parent writable by others could move
      the directory away. The only way to get a [t]. *)

  val path : 'state t -> Abs_path.t
end

module Socket_path : sig
  type t
  (** [<directory>/<20 hex>.sock], at most 103 bytes, derived from a nonce. The
      only way to get one is {!Mesh_claude_wake.socket_path}. *)

  val of_name : Dir.private_dir Dir.t -> string -> t option
  (** [of_name dir name]: [name] must be 20 lowercase hex digits and [.sock];
      [None] when the whole path exceeds 103 bytes (macOS [sun_path]). Only a
      directory that {!Dir.check} accepted can hold a socket. *)

  val to_string : t -> string
end

(** The value of [crossSessionInbound]. *)
module Setting : sig
  type t = Accept | Hold | Refuse

  val of_json : Yojson.Safe.t -> t option
  (** [None] for any value that is not exactly one of the three strings. *)
end

(** Where a settings source can come from, in Claude's order of precedence
    (managed first), and why a verdict is negative. *)
type source = Managed | Command_line | User | Project | Project_local

type refusal =
  | Unreadable of string  (** a source Mesh cannot read with certainty *)
  | Unrecognised_value of source
  | Project_tightens of source
  | Setting_is of Setting.t
  | Bypass_without_accept
  | Moves_project_root

type verdict = Delivers_automatically | Typed_notice of refusal
