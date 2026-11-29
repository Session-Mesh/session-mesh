(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let find all to_string name = List.find_opt (fun x -> to_string x = name) all

module Preset = struct
  type t =
    | Claude
    | Codex
    | Codex_yolo
    | Opencode
    | Agy
    | Copilot
    | Gemini
    | Pi
    | Vibe

  let all =
    [ Claude; Codex; Codex_yolo; Opencode; Agy; Copilot; Gemini; Pi; Vibe ]

  let to_string = function
    | Claude -> "claude"
    | Codex -> "codex"
    | Codex_yolo -> "codex-yolo"
    | Opencode -> "opencode"
    | Agy -> "agy"
    | Copilot -> "copilot"
    | Gemini -> "gemini"
    | Pi -> "pi"
    | Vibe -> "vibe"

  let of_string = find all to_string
end

module Agent = struct
  type t = Claude | Codex | Opencode | Agy | Copilot | Gemini | Pi | Vibe

  let all = [ Claude; Codex; Opencode; Agy; Copilot; Gemini; Pi; Vibe ]

  let to_string = function
    | Claude -> "claude"
    | Codex -> "codex"
    | Opencode -> "opencode"
    | Agy -> "agy"
    | Copilot -> "copilot"
    | Gemini -> "gemini"
    | Pi -> "pi"
    | Vibe -> "vibe"

  let of_string = find all to_string

  let of_preset : Preset.t -> t = function
    | Claude -> Claude
    | Codex | Codex_yolo -> Codex
    | Opencode -> Opencode
    | Agy -> Agy
    | Copilot -> Copilot
    | Gemini -> Gemini
    | Pi -> Pi
    | Vibe -> Vibe
end

module Resumable = struct
  type t = Claude | Codex | Opencode | Gemini | Agy | Copilot | Vibe

  let all = [ Claude; Codex; Opencode; Gemini; Agy; Copilot; Vibe ]

  let to_agent : t -> Agent.t = function
    | Claude -> Claude
    | Codex -> Codex
    | Opencode -> Opencode
    | Gemini -> Gemini
    | Agy -> Agy
    | Copilot -> Copilot
    | Vibe -> Vibe

  let to_string t = Agent.to_string (to_agent t)
  let of_string = find all to_string
end
