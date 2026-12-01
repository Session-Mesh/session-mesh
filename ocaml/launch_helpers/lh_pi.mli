(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server._pi_runtime(environ)]: [pimcp.prepare(CONF_DIR, environ)], the Pi
    executable and a private agent directory whose [mcp.json] adds Mesh's
    servers to the user's (their ["enabled": false] kept) and whose other
    entries link to the user's own. *)

open Lh_types

type runtime = { executable : Abs_path.t; overlay : Abs_path.t }

val pi_runtime : config -> Env.t -> runtime Lh_error.r
(** {pre} [env] is the launch's environment (the process's, or a profile's).
    {post} [Ok]: [overlay] is a new directory under
    [CONF_DIR/pi-agent-overlays], mode 0700, holding [mcp.json] (0600) and a
    link per other entry of the user's agent directory.
    {violates} [Error (Http Service_unavailable)] with [PiUnavailable]'s text
    when Pi is missing, older than 1.3.0 or unreadable, the board bridge is not
    installed, the user's [mcp.json] is not a JSON object with an object
    [mcpServers], or a file operation fails ([Could not prepare Mesh MCP for
    Pi: <strerror>]); [Crash] when Pi's version output is not UTF-8 or a [~user]
    cannot be expanded. Files made before a failure stay, as in Python. *)
