(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Claude : Client_intf.CLIENT
module Codex : Client_intf.CLIENT
module Opencode : Client_intf.CLIENT
module Agy : Client_intf.CLIENT
module Copilot : Client_intf.CLIENT
module Gemini : Client_intf.CLIENT
module Pi : Client_intf.CLIENT
module Vibe : Client_intf.CLIENT

val registry : Client_registry.t
val find : Launch_agent.Agent.t -> Client_registry.declaration
val named : string -> Client_registry.declaration option
val preset : Launch_agent.Preset.t -> Client_registry.declaration
