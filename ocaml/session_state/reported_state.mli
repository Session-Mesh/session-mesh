(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What the hooks reported, applied to a described mesh ([server.py]
    [_apply_reported_state], [_apply_copilot_hooks], [_agy_quiet_seconds]).
    Each entry is a JSON object with its ["agent"] and ["hook"] (see
    {!Event_state.expose}); the functions return the entries, the agent
    objects changed as the Python changes them in place. *)

val agy_quiet_default : float
(** 30 s *)

val agy_quiet_seconds : string option -> float
(** [MESH_AGY_QUIET_SECONDS]: a finite number of seconds from 1 to 600, else
    the default (the log line Python prints is the caller's). *)

val apply_reported_state : now:float -> agy_quiet:float -> Yojson.Safe.t list -> Yojson.Safe.t list
(** OpenCode, Gemini, Antigravity, Vibe and Pi: the report replaces the
    store-based guess of the state and names the conversation. A report from
    before the agent process started is ignored. Pi counts only for the
    foreground process whose pid the hook names, and changes the state only
    for a non-default account with a context revision. *)

val apply_copilot_hooks : Yojson.Safe.t list -> Yojson.Safe.t list
(** Copilot: the latest report names the conversation and the state. *)
