(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let all p s = String.for_all p s
let hex c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')
let alnum c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')

let uuid s =
  String.length s = 36
  && List.for_all (fun i -> s.[i] = '-') [ 8; 13; 18; 23 ]
  && all (fun c -> c = '-' || hex c) s
  && List.length (String.split_on_char '-' s) = 5

let valid agent sid =
  match Launch_agent.Agent.to_string agent with
  | "claude" | "codex" | "pi" | "gemini" | "copilot" | "vibe" -> uuid sid
  | "opencode" ->
      let n = String.length sid in
      n >= 12 && n <= 64 && String.sub sid 0 4 = "ses_" && all alnum (String.sub sid 4 (n - 4))
  | "agy" ->
      let n = String.length sid in
      n >= 8 && n <= 64 && alnum sid.[0] && all (fun c -> alnum c || c = '_' || c = '-') sid
  | _ -> false
