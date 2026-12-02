(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [launchplan.py]: the one fresh-session command of each preset, and the
    refusal of owner-typed options that bypass approvals or pick the
    conversation. Never a shell string. *)

type t
(** A validated plan: the preset and its argv. *)

val preset : t -> Launch_agent.Preset.t
val argv : t -> Launch_resume.Arg.t list

val command : t -> string list
(** [LaunchPlan.command()]: the words, the executable first. *)

type error =
  | Invalid_argument
      (** [InvalidLaunchPlan("launch argv contains an invalid argument")]: a
          word built from the installation (a helper path) is empty or holds
          NUL. *)

val build : Launch_install.t -> Launch_agent.Preset.t -> (t, error) result
(** [build(kind)]. Claude: [claude --settings <Mesh hooks>] and, with the board
    bridge installed, [--mcp-config <servers>]. Codex:
    {!Launch_resume.codex_args} (so [-c tui.raw_output_mode=false] last
    before the bridge items), [--yolo] first for [codex-yolo] only, then the
    bridge's [-c] items and the project context hook. Pi: [pi -e builtin:mcp].
    Others: the bare name. The argv starts with the preset's executable by
    construction. *)

(** {1 Mesh's servers and hooks, as words}

    What [agentmcp.inject] adds to a resumed command ({!Launch_inject}). *)

val claude_mcp_config : Launch_install.server list -> string option
(** [agentmcp._claude_config(servers)]: [None] without a server. *)

val codex_items : Launch_install.server list -> string list
(** [agentmcp._codex_config(servers)]: the [-c] items. *)

val codex_hook_item : Launch_install.t -> Launch_install.hook -> string
(** [agentmcp._codex_hook_item(event, argv)]. *)

val catalogue :
  Launch_install.t -> (Launch_agent.Preset.t * string list, error) result list
(** [catalogue()], in preset order. *)

val refusal : Launch_agent.Preset.t -> string list -> string option
(** [refusal(kind, tokens)]: the first owner option Mesh must not accept
    ([--yolo], [-a never], [-c approval_policy=never], [--resume], a subcommand
    word anywhere...), as Python names it, else [None]. *)
