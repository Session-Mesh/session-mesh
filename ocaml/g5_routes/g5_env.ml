(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type member = Claude | Codex

let member_of_string = function
  | "claude" -> Some Claude
  | "codex" -> Some Codex
  | _ -> None

let member_field = function
  | Claude -> "claude_config_dir"
  | Codex -> "codex_home"

let member_variable = function
  | Claude -> "CLAUDE_CONFIG_DIR"
  | Codex -> "CODEX_HOME"

let member_shown = function Claude -> "Claude" | Codex -> "Codex"

let account_overrides = function
  | "CLAUDE_CONFIG_DIR" ->
      [
        "ANTHROPIC_API_KEY";
        "ANTHROPIC_AUTH_TOKEN";
        "CLAUDE_CODE_OAUTH_TOKEN";
        "CLAUDE_CODE_OAUTH_REFRESH_TOKEN";
        "CLAUDE_CODE_USE_BEDROCK";
        "CLAUDE_CODE_USE_VERTEX";
        "CLAUDE_CODE_USE_FOUNDRY";
        "AWS_BEARER_TOKEN_BEDROCK";
        "ANTHROPIC_FOUNDRY_API_KEY";
      ]
  | "CODEX_HOME" -> [ "OPENAI_API_KEY"; "CODEX_API_KEY"; "CODEX_ACCESS_TOKEN" ]
  | _ -> []

let provider_overrides =
  [
    "ANTHROPIC_API_KEY";
    "ANTHROPIC_AUTH_TOKEN";
    "OPENAI_API_KEY";
    "GOOGLE_API_KEY";
    "GEMINI_API_KEY";
    "OPENROUTER_API_KEY";
    "AZURE_OPENAI_API_KEY";
    "GOOGLE_GENERATIVE_AI_API_KEY";
    "OPENAI_BASE_URL";
    "ANTHROPIC_BASE_URL";
  ]

type launch_agent = L_claude | L_codex | L_pi | L_opencode

let launch_agent_of_string = function
  | "claude" -> Some L_claude
  | "codex" -> Some L_codex
  | "pi" -> Some L_pi
  | "opencode" -> Some L_opencode
  | _ -> None

let role_variable = function
  | L_claude -> [ ("config", "CLAUDE_CONFIG_DIR") ]
  | L_codex -> [ ("config", "CODEX_HOME") ]
  | L_pi -> [ ("config", "PI_CODING_AGENT_DIR") ]
  | L_opencode ->
      [
        ("config", "XDG_CONFIG_HOME");
        ("data", "XDG_DATA_HOME");
        ("state", "XDG_STATE_HOME");
        ("cache", "XDG_CACHE_HOME");
      ]

let launch_variables a = List.map snd (role_variable a)

let launch_roles = function
  | L_claude -> [ "config"; "history" ]
  | L_codex -> [ "config"; "state" ]
  | L_pi -> [ "config"; "history" ]
  | L_opencode -> [ "config"; "data"; "state"; "cache" ]

let profile_overrides = function
  | L_opencode ->
      [ "OPENCODE_DB"; "OPENCODE_CONFIG"; "OPENCODE_CONFIG_CONTENT" ]
  | L_claude | L_codex | L_pi -> []

let agents_only = "An account alias applies to Claude and Codex sessions only"
let unknown = "Unknown account alias (accounts.json on the runner)"

let refused =
  "Account alias refused: check accounts.json and its folders on the runner \
   (details in the server log)"

let pi_unavailable =
  "Pi requires a bound native account profile; the session or recovery offer \
   was not changed"
