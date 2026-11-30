(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The launch side of the Claude messaging-socket wake: port of the parts of
    [claudewake.py] that decide whether a launch command gets Mesh's socket, and
    that clear a stopped session's socket. The wake itself (the [Poster] and its
    remembered lines) is not part of this library.

    The socket is added only when this Claude accepts the option, when Claude
    will deliver Mesh's line without asking ({!Mesh_claude_policy}), when the
    board bridge is in the command, and when the directory is private. Any doubt
    leaves the command unchanged. *)

open Mesh_wake_types

val min_version : int * int * int
(** The first release in which Mesh verified [--messaging-socket-path]. *)

val socket_option : string
val max_socket_path : int

val socket_name : Nonce.t -> string
(** [<20 hex>.sock], the hash of the nonce under Mesh's domain separator. *)

val socket_path : Dir.private_dir Dir.t -> Nonce.t -> Socket_path.t option
(** The socket to give Claude, in a directory checked private. [None] when the
    path would exceed {!max_socket_path} bytes. *)

val wake_directory :
  preferred:Abs_path.t -> fallback_root:Abs_path.t -> Abs_path.t
(** [Path(preferred)] (see {!Abs_path.normalize}) when a socket path fits there,
    else [<fallback_root>/session-mesh-<uid>-<8 hex>], the hex hashing that
    normalised form, as Python does. *)

val ensure_directory : Abs_path.t -> Dir.private_dir Dir.t option
(** Create the directory (mode 0700) when needed; [None] for a link, a file or a
    directory open to others or owned by another user. *)

val clear_socket : Dir.private_dir Dir.t -> Nonce.t -> unit
(** Remove the socket a stopped Claude left at its path: only a socket of this
    user, under Mesh's naming, in the private directory. Never raises. *)

val supported : env:(string * string) list -> bool
(** Whether the [claude] first on the session's [PATH] answers [--version] with
    [X.Y.Z (Claude Code)] at least {!min_version}. The check runs with no
    standard input, from [/], within 3 seconds; at the deadline the process
    group it leads (it runs under setsid) is killed. As Python's subprocess, a
    bare [claude] (found in an empty [PATH] entry) is executed, from [/], under
    each entry of the session's [PATH] in turn. *)

type board_entry =
  | Board_entry_present
  | Board_entry_absent
      (** Whether the board bridge is installed and the command carries its
          [--mcp-config] entry. The caller decides it (the Python [agentmcp]
          module). *)

type kept =
  | Not_claude
  | Has_socket_option
  | Unparsable_command
  | Version_unsupported
  | No_board_entry
  | Policy_refuses of refusal
  | No_socket_path
  | Directory_not_private
  | Launch_failed  (** an exception: Python's [except Exception] *)

type launch = Socket_added of string | Kept of kept

val launch_command :
  context:Mesh_claude_policy.context ->
  command:string ->
  nonce:Nonce.t ->
  directory:Abs_path.t ->
  cwd:string ->
  board:board_entry ->
  launch
(** Never raises (except [Sys.Break]). [Socket_added] holds the new command
    line. It creates the remembered-lines file once ([wake-lines.json], mode
    0600, never replaced). *)

val ensure_directory_if_present : Abs_path.t -> Dir.private_dir Dir.t option
(** {!Dir.check} of an existing directory, without creating it: what
    {!clear_socket} and the [socket-path] request need. *)
