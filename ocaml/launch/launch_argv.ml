(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type conversation = string

let conversation s = if String.contains s '\000' then None else Some s
let conversation_text s = s

type flag =
  | Resume
  | Session
  | Conversation_flag
  | Resume_subcommand
  | Standalone
  | No_alt_screen
  | Config
  | Hook_trust_bypass
  | Yolo
  | Settings
  | Mcp_config
  | Extension

type value =
  | Settings_json of string
  | Config_item of string
  | Mcp_json of string
  | Builtin_mcp

type arg =
  | Program of Launch_agent.Agent.t
  | Flag of flag
  | Resume_equals of conversation
  | Conversation of conversation
  | Value of value
  | Saved of string

let program p = Program p
let flag f = Flag f
let resume_equals c = Resume_equals c
let conversation_arg c = Conversation c
let value v = Value v
let saved words = List.map (fun w -> Saved w) words

let flag_word = function
  | Resume -> "--resume"
  | Session -> "--session"
  | Conversation_flag -> "--conversation"
  | Resume_subcommand -> "resume"
  | Standalone -> "--standalone"
  | No_alt_screen -> "--no-alt-screen"
  | Config -> "-c"
  | Hook_trust_bypass -> "--dangerously-bypass-hook-trust"
  | Yolo -> "--yolo"
  | Settings -> "--settings"
  | Mcp_config -> "--mcp-config"
  | Extension -> "-e"

let word = function
  | Program p -> Launch_agent.Agent.to_string p
  | Flag f -> flag_word f
  | Resume_equals c -> "--resume=" ^ c
  | Conversation c -> c
  | Value (Settings_json s | Config_item s | Mcp_json s) -> s
  | Value Builtin_mcp -> "builtin:mcp"
  | Saved w -> w

let render args = List.map word args
