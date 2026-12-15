(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let policy (agent : Launch_agent.Agent.t) =
  let open G7b_launch in
  match agent with
  | Pi -> { default_client_policy with native_protocol = Prepared_resume;
      preparation_context = Prepare_source; in_place = Native_only }
  | Opencode -> { default_client_policy with native_protocol = Receipt_report;
      preparation_context = Prepare_source; in_place = Always; fresh_on_new_session = true }
  | Gemini -> { default_client_policy with in_place = Always; home_refusal = Some gemini_in_home }
  | Claude | Codex | Copilot | Vibe -> { default_client_policy with in_place = Always }
  | Agy -> default_client_policy
