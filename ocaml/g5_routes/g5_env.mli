(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The environment variables of an account alias and of a native profile
    launch (the constants of server.py around [ACCOUNT_OVERRIDES] and
    [_PROFILE_LAUNCH_ENV]). *)

(** An agent an alias applies to ([ACCOUNT_MEMBER]). *)
type member = Claude | Codex

val member_of_string : string -> member option

val member_field : member -> string
(** [claude_config_dir], [codex_home]. *)

val member_variable : member -> string
(** [CLAUDE_CONFIG_DIR], [CODEX_HOME]. *)

val member_shown : member -> string
(** ["Claude"], ["Codex"]. *)

val account_overrides : string -> string list
(** [ACCOUNT_OVERRIDES.get(variable, ())]. *)

val provider_overrides : string list
(** [_PROFILE_PROVIDER_OVERRIDES]. *)

(** The agents [_PROFILE_LAUNCH_ENV] knows. *)
type launch_agent = L_claude | L_codex | L_pi | L_opencode

val launch_agent_of_string : string -> launch_agent option
val launch_variables : launch_agent -> string list
val launch_roles : launch_agent -> string list

val role_variable : launch_agent -> (string * string) list
(** [_PROFILE_ROLE_ENV]. *)

val profile_overrides : launch_agent -> string list
(** [_PROFILE_OVERRIDES.get(agent, ())]. *)

val agents_only : string
(** [ACCOUNT_AGENTS_ONLY]. *)

val unknown : string
(** [ACCOUNT_UNKNOWN]. *)

val refused : string
(** [ACCOUNT_REFUSED]. *)

val pi_unavailable : string
(** [PI_PROFILE_UNAVAILABLE]. *)
