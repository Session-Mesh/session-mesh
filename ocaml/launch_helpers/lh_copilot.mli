(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server._copilot_command]: Copilot CLI with Mesh's servers
    ([--additional-mcp-config], the mesh's reach in the board's own [env]) and
    state plugin ([--plugin-dir]) as options of this run, last so that they win,
    and the event helper in [MESH_EVENT_BIN]. *)

open Lh_types

val copilot_command : config -> string -> Shell_line.t Lh_error.r
(** {violates} [Bad_request "Non-canonical Copilot command"] when the first
    word is not [copilot]; [Crash] for a command [shlex.split] refuses. *)

val copilot_args : config -> Lh_common.Reach.t -> string list
(** [agentmcp.copilot_args(reach=...)]. *)
