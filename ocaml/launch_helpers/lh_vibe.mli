(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server._prepare_vibe] ([_vibe_launch]): Mistral Vibe with Mesh's servers in
    [VIBE_MCP_SERVERS] (the user's restrictions on them repeated, the session
    token expanded by an inner [/bin/sh] so that no argument holds it) and the
    state hooks in a private, read-only directory given with [--add-dir]. *)

open Lh_types

(** The id of one launch's hooks directory ([vibe-] and 24 hex digits): what the
    PTY host's session meta records as [vibe_hooks]. *)
module Launch_id : sig
  type t

  val to_string : t -> string
end

type launch = { command : Shell_line.t; hooks : Launch_id.t option }
(** [server.VibeLaunch]: [hooks] when the line names a hooks directory. *)

val prepare_vibe : config -> string -> cwd:string -> launch Lh_error.r
(** [prepare_vibe config command ~cwd].
    {post} with the event helper installed,
    [CONF_DIR/mesh-vibe-hooks/<id>] holds only [.vibe/hooks.toml] (0400),
    directories 0500, and the line passes it with [--add-dir].
    {violates} [Bad_request "Non-canonical Vibe command"] when the first
    word's basename is not [vibe]; [Conflict "Mistral Vibe: ..."]
    ([VibeRefused]) for a user or project [config.toml] that cannot be opened,
    is not a regular file, is over 1 MiB, is not UTF-8, or disables more than
    256 tools of one server; [Service_unavailable] when the hooks directory
    cannot be made (the partial directory is removed); [Crash] for a command
    [shlex.split] refuses. *)

(** {1 Pieces, for the tests} *)

type limits = { disabled : bool; disabled_tools : string list }

type limits_error =
  | Vibe_refused of string  (** [VibeRefused]'s text. *)
  | Home_unknown  (** [VIBE_HOME] names an unknown [~user]: [RuntimeError]. *)

val user_limits :
  config -> cwd:string -> Server_name.t -> (limits, limits_error) result
(** [agentmcp.vibe_user_limits(cwd, name=...)]. *)

val mcp_value :
  config ->
  Lh_common.Reach.t ->
  (Server_name.t * limits) list ->
  (string * string) option
(** [agentmcp.vibe_mcp_value]: the two texts around the session token. *)

val shell_words : string -> string
(** [agentmcp.vibe_shell_words]. *)
