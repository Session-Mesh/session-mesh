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
  | Settings
  | Mcp_config
  | Extension

let flag_word = function
  | Resume -> "--resume"
  | Session -> "--session"
  | Conversation_flag -> "--conversation"
  | Resume_subcommand -> "resume"
  | Standalone -> "--standalone"
  | No_alt_screen -> "--no-alt-screen"
  | Config -> "-c"
  | Settings -> "--settings"
  | Mcp_config -> "--mcp-config"
  | Extension -> "-e"

type bypass = Hook_trust_bypass | Yolo

let bypass_word = function
  | Hook_trust_bypass -> "--dangerously-bypass-hook-trust"
  | Yolo -> "--yolo"

type value =
  | Settings_json of string
  | Config_item of string
  | Mcp_json of string
  | Builtin_mcp

let value_word = function
  | Settings_json s | Config_item s | Mcp_json s -> s
  | Builtin_mcp -> "builtin:mcp"
