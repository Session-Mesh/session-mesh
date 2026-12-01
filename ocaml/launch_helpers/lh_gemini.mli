(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server._gemini_command]: Gemini started with [GEMINI_CLI_HOME] pointing at
    Mesh's private overlay of the user's [~/.gemini] ([agentmcp.gemini_home]):
    its [settings.json] is the user's with Mesh's servers and state hooks added,
    its other entries link to the user's own, and the trusted folders stay the
    user's real file ([GEMINI_CLI_TRUSTED_FOLDERS_PATH]). *)

open Lh_types

val gemini_command : config -> string -> Shell_line.t Lh_error.r
(** [gemini_command config command]: [env GEMINI_CLI_HOME=...
    GEMINI_CLI_TRUSTED_FOLDERS_PATH=... <command>], [command] as given.
    {post} [CONF_DIR/gemini-home/.gemini] exists (0700); its [settings.json]
    was replaced atomically; links to entries the user removed or moved are
    gone; the redirected [trustedFolders.json] is not there.
    {violates} [Gemini_settings_refused] ([Gemini settings: ...]) when the
    user's [settings.json] is a dangling link, not a regular file, over 1 MiB,
    not strict JSON ([NaN] and [Infinity] refused), not an object, or holds a
    non-object [mcpServers] or [hooks] or a non-list hook event; or when a file
    operation fails ([str(OSError)]). *)

(** {1 Pieces, for the tests} *)

val settings :
  config -> Yojson.Safe.t -> Lh_common.Reach.t -> (Yojson.Safe.t, string) result
(** [agentmcp.gemini_settings(user, reach)] of a decoded object; [Error] is the
    [ValueError]'s text. *)

val is_mesh_hook : Yojson.Safe.t -> bool
(** [agentmcp._is_mesh_gemini_hook]. *)
