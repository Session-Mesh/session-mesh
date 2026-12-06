(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The Session Mesh plugin of Antigravity (agy): [plugin.json], [hooks.json]
    (the two state hooks, run by the event helper) and, when the board bridge is
    installed, [mcp_config.json] (the board, and the tracker when it is
    installed). agy has no per-session configuration, so [scripts/agy-setup.sh]
    writes these files once ([mesh-platform agy-plugin]) and runs
    [agy plugin install] on them. No file holds a credential: the bridge and the
    hook read the session token from the terminal's environment. Each text is
    [json.dumps(value, indent=2)] and a newline, the bytes
    [agentmcp.agy_plugin_files] wrote. *)

val name : string
(** [session-mesh]: the plugin's name, and the key of its hook table. *)

val files :
  ?bridge:string -> ?event:string -> Launch_install.t -> (string * string) list
(** [(file name, text)] in the order [plugin.json], [hooks.json],
    [mcp_config.json]. [bridge] (default {!Launch_install.board}) is the board
    bridge; the empty string, or a path that is not an executable file, leaves
    [mcp_config.json] out. [event] (default {!Launch_install.event_helper}) is
    the hook program, shell-quoted in each hook command. *)

type write_error =
  | No_bridge of string  (** The board bridge (this path) is not executable. *)
  | Not_empty of string  (** The target exists and holds entries. *)
  | Io of string  (** A file operation failed. *)

val write_error_message : write_error -> string

val write : Launch_install.t -> string -> (unit, write_error) result
(** [write install directory]: the plugin into a new or empty directory (created
    with its parents, mode 0777 less the umask), each file 0666 less the umask.
    Refused, writing nothing, without the board bridge: an installed plugin
    without it would run the hooks and offer no board tool. *)
