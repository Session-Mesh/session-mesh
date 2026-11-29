(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type agent = Claude | Codex | Opencode | Agy | Copilot | Gemini | Pi | Vibe
type feature = Board_mcp | History | Resume | Structured_output
type status = Supported | Unavailable | Unknown

let agents = [ Claude; Codex; Opencode; Agy; Copilot; Gemini; Pi; Vibe ]
let features = [ Board_mcp; History; Resume; Structured_output ]

let agent_name = function
  | Claude -> "claude"
  | Codex -> "codex"
  | Opencode -> "opencode"
  | Agy -> "agy"
  | Copilot -> "copilot"
  | Gemini -> "gemini"
  | Pi -> "pi"
  | Vibe -> "vibe"

let agent_of_string s = List.find_opt (fun a -> agent_name a = s) agents

let feature_name = function
  | Board_mcp -> "board_mcp"
  | History -> "history"
  | Resume -> "resume"
  | Structured_output -> "structured_output"

let feature_of_string s = List.find_opt (fun f -> feature_name f = s) features

let status_name = function
  | Supported -> "supported"
  | Unavailable -> "unavailable"
  | Unknown -> "unknown"

(* Every agent Mesh integrates has the board, history and resume; none has structured output verified.
   [Unavailable] is the status of a plain agent, which the catalogue no longer holds. *)
let status (_ : agent) = function
  | Board_mcp | History | Resume -> Supported
  | Structured_output -> Unknown

type unsupported = { agent : agent; feature : feature; status : status }

let require_supported agent feature =
  match status agent feature with
  | Supported -> Ok ()
  | (Unavailable | Unknown) as status -> Error { agent; feature; status }

let codex_subcommands =
  [
    "exec";
    "e";
    "review";
    "fork";
    "apply";
    "a";
    "login";
    "logout";
    "mcp";
    "proto";
    "cloud";
    "queue";
    "completion";
    "sandbox";
    "debug";
    "agents";
    "plugin";
    "app-server";
    "remote-control";
    "update";
    "doctor";
    "archive";
    "delete";
    "migrate-rollouts";
    "migrate-nfs-db";
    "unarchive";
    "exec-server";
    "features";
    "help";
  ]

let basename s =
  match String.rindex_opt s '/' with
  | None -> s
  | Some i -> String.sub s (i + 1) (String.length s - i - 1)

let node_entry = function
  | Claude -> Some [ "@anthropic-ai"; "claude-code"; "cli.js" ]
  | Codex -> Some [ "@openai"; "codex"; "bin"; "codex.js" ]
  | Opencode -> Some [ "opencode-ai"; "bin"; "opencode" ]
  | Gemini -> Some [ "@google"; "gemini-cli"; "bundle"; "gemini.js" ]
  | Agy | Copilot | Pi | Vibe -> None

let package = function
  | Claude -> Some "@anthropic-ai/claude-code"
  | Codex -> Some "@openai/codex"
  | Opencode -> Some "opencode-ai"
  | Gemini -> Some "@google/gemini-cli"
  | Agy | Copilot | Pi | Vibe -> None

let rec take_last n l =
  let len = List.length l in
  if len <= n then l else take_last n (List.tl l)

let is_node_entry agent script =
  match node_entry agent with
  | None -> false
  | Some want ->
      String.length script > 0
      && script.[0] = '/'
      && take_last (List.length want) (String.split_on_char '/' script) = want

let version_like s =
  match String.split_on_char '.' s with
  | [ a; b; c ] ->
      List.for_all
        (fun p ->
          p <> "" && String.for_all (fun ch -> ch >= '0' && ch <= '9') p)
        [ a; b; c ]
  | _ -> false

let package_version_ok s =
  s <> ""
  && String.for_all
       (fun c ->
         (c >= '0' && c <= '9')
         || (c >= 'a' && c <= 'z')
         || (c >= 'A' && c <= 'Z')
         || c = '.' || c = '_' || c = '-')
       s

let is_package agent spec =
  match package agent with
  | None -> false
  | Some name ->
      spec = name
      ||
      let p = name ^ "@" in
      let pl = String.length p in
      String.length spec > pl
      && String.sub spec 0 pl = p
      && package_version_ok (String.sub spec pl (String.length spec - pl))

let rec drop_while p = function x :: r when p x -> drop_while p r | l -> l
let starts_dash w = String.length w > 0 && w.[0] = '-'

let entry_args agent argv =
  match argv with
  | [] -> None
  | arg0 :: rest -> (
      let first = basename arg0 in
      let own =
        first = agent_name agent || (agent = Vibe && first = "vibe-rs")
      in
      if own then Some rest
      else if
        agent = Claude
        && String.length arg0 > 0
        && arg0.[0] = '/'
        && version_like first
        && take_last 2
             (List.rev (List.tl (List.rev (String.split_on_char '/' arg0))))
           = [ "claude"; "versions" ]
        && List.length (String.split_on_char '/' arg0) >= 3
      then Some rest
      else
        let node = first = "node" || first = "nodejs" in
        match (node, rest) with
        | true, script :: after
          when node_entry agent <> None && is_node_entry agent script ->
            Some after
        | _ ->
            let gemini_node =
              if agent = Gemini && node then
                match drop_while starts_dash rest with
                | script :: after
                  when String.length script > 0
                       && script.[0] = '/'
                       && (basename script = "gemini"
                          || basename script = "gemini.js") ->
                    Some after
                | _ -> None
              else None
            in
            if gemini_node <> None then gemini_node
            else if first = "npx" || first = "bunx" then
              match drop_while (fun w -> w = "-y" || w = "--yes") rest with
              | spec :: after when is_package agent spec -> Some after
              | _ -> None
            else None)

let shell_command_index argv =
  match argv with
  | [] -> None
  | sh :: rest when List.mem (basename sh) [ "sh"; "bash"; "dash"; "zsh" ] ->
      let n = List.length argv in
      let rec go i = function
        | [] -> None
        | w :: tl ->
            let dashed = starts_dash w in
            let double = String.length w >= 2 && w.[0] = '-' && w.[1] = '-' in
            if (not dashed) || double then None
            else if
              String.contains (String.sub w 1 (String.length w - 1)) 'c'
              && i + 1 < n
            then Some (i + 1)
            else go (i + 1) tl
      in
      go 1 rest
  | _ :: _ -> None
