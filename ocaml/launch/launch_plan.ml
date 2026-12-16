(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module A = Launch_resume.Arg
module P = Launch_agent.Preset
module Ag = Launch_agent.Agent
module J = Launch_json

type t = { preset : P.t; argv : A.t list }
type error = Invalid_argument

let preset t = t.preset
let argv t = t.argv
let command t = A.render t.argv

(* agentmcp._claude_config and _codex_config, for Mesh's own fresh command. *)
let claude_mcp_config servers =
  match servers with
  | [] -> None
  | servers ->
      let entry (s : Launch_install.server) =
        ( s.name,
          J.Object
            ([ ("command", J.String s.command); ("args", J.List (List.map (fun arg -> J.String arg) s.args)) ]
            @
            match s.env with
            | [] -> []
            | env ->
                [
                  ( "env",
                    J.Object (List.map (fun (k, v) -> (k, J.String v)) env) );
                ]) )
      in
      Some
        (J.encode ~ensure_ascii:true J.Compact
           (J.Object [ ("mcpServers", J.Object (List.map entry servers)) ]))

let codex_items servers =
  List.concat_map
    (fun (s : Launch_install.server) ->
      let key = "mcp_servers." ^ s.name in
      [
        key ^ ".command="
        ^ J.encode ~ensure_ascii:true J.Compact (J.String s.command);
        key ^ ".args=" ^ J.encode ~ensure_ascii:true J.Compact (J.List (List.map (fun arg -> J.String arg) s.args));
        key ^ ".env_vars="
        ^ J.encode ~ensure_ascii:true J.Compact
            (J.List (List.map (fun n -> J.String n) s.env_names));
      ]
      @
      match s.env with
      | [] -> []
      | env ->
          [
            key ^ ".env="
            ^ Launch_toml.inline
                (Launch_toml.Table
                   (List.map (fun (k, v) -> (k, Launch_toml.String v)) env));
          ])
    servers

let codex_hook_item install { Launch_install.event; argv } =
  Printf.sprintf "hooks.%s=[{hooks=[{type=\"command\",command=%s,timeout=%s}]}]"
    event
    (Launch_toml.inline (Launch_toml.String (Launch_shlex.join argv)))
    (Launch_install.codex_timeout install)

let codex_hook_items install =
  List.map (codex_hook_item install) (Launch_install.project_hooks install Ag.Codex)

let config items =
  List.concat_map
    (fun item -> [ A.flag Config; A.value (Config_item item) ])
    items

let build install (preset : P.t) =
  let argv =
    match preset with
    | Claude ->
        let settings = Launch_resume.claude_inline install in
        let mcp =
          match
            claude_mcp_config (Launch_install.servers install Ag.Claude)
          with
          | Some json -> [ A.flag Mcp_config; A.value (Mcp_json json) ]
          | None -> []
        in
        (A.program Claude :: settings) @ mcp
    | Codex | Codex_yolo ->
        (A.program Codex :: A.preset_bypass preset)
        @ Launch_resume.codex_args []
        @ config (codex_items (Launch_install.servers install Ag.Codex))
        @ config (codex_hook_items install)
    | Pi -> [ A.program Pi; A.flag Extension; A.value Builtin_mcp ]
    | Opencode -> [ A.program Opencode ]
    | Gemini -> [ A.program Gemini ]
    | Agy -> [ A.program Agy ]
    | Vibe -> [ A.program Vibe ]
    | Copilot -> [ A.program Copilot ]
  in
  if List.exists (fun w -> w = "" || String.contains w '\000') (A.render argv)
  then Error Invalid_argument
  else Ok { preset; argv }

let catalogue install =
  List.map
    (fun p -> Result.map (fun t -> (p, command t)) (build install p))
    P.all

(* refusal *)
let yolo_flags : Ag.t -> string list = function
  | Codex ->
      [
        "--yolo";
        "--dangerously-bypass-approvals-and-sandbox";
        "--dangerously-bypass-hook-trust";
      ]
  | Claude ->
      [
        "--dangerously-skip-permissions"; "--allow-dangerously-skip-permissions";
      ]
  | Opencode -> [ "--auto" ]
  | Agy -> [ "--dangerously-skip-permissions" ]
  | Copilot ->
      [
        "--yolo"; "--allow-all"; "--allow-all-tools"; "--allow-all-paths";
        "--allow-all-urls";
      ]
  | Gemini -> [ "--yolo"; "-y" ]
  | Vibe -> [ "--auto-approve"; "--yolo" ]
  | Pi -> []

let yolo_pairs : Ag.t -> (string * string) list = function
  | Codex ->
      [
        ("-a", "never");
        ("--ask-for-approval", "never");
        ("-s", "danger-full-access");
        ("--sandbox", "danger-full-access");
      ]
  | Claude -> [ ("--permission-mode", "bypassPermissions") ]
  | Gemini -> [ ("--approval-mode", "yolo") ]
  | Vibe -> [ ("--approval-policy", "auto-approve"); ("--agent", "auto-approve") ]
  | Opencode | Agy | Copilot | Pi -> []

let yolo_overrides =
  [
    ("approval_policy", "never");
    ("ask_for_approval", "never");
    ("sandbox_mode", "danger-full-access");
    ("sandbox", "danger-full-access");
  ]

let conversation_options : Ag.t -> string list = function
  | Claude ->
      [ "--session-id"; "--continue"; "-c"; "--resume"; "-r"; "--fork-session" ]
  | Codex -> []
  | Pi ->
      [
        "--session-id";
        "--session";
        "--session-dir";
        "--continue";
        "-c";
        "--resume";
        "-r";
        "--fork";
      ]
  | Opencode -> [ "--continue"; "-c"; "--session"; "-s"; "--fork" ]
  | Gemini -> [ "--resume"; "-r"; "--session-file"; "--session-id" ]
  | Agy -> [ "--continue"; "-c"; "--conversation" ]
  | Copilot -> [ "--resume"; "--connect" ]
  | Vibe -> [ "--resume"; "--continue"; "-c" ]

let subcommands : Ag.t -> string list = function
  | Codex ->
      [
        "exec";
        "review";
        "resume";
        "apply";
        "mcp";
        "mcp-server";
        "completion";
        "login";
        "logout";
        "app-server";
        "proto";
        "cloud";
        "sandbox";
        "debug";
      ]
  | Opencode -> [ "session"; "export"; "import" ]
  | Claude | Agy | Copilot | Gemini | Pi | Vibe -> []

let starts_dash w = String.starts_with ~prefix:"-" w

(* _option_pairs: the pairs up to the first positional, and the words from it. *)
let option_pairs tokens short_options =
  let rec go acc = function
    | token :: rest when starts_dash token && token <> "-" -> (
        if
          Launch_text.code_points token > 2
          && Char.code token.[1] < 0x80
          && List.mem (String.sub token 0 2) short_options
          && not (String.starts_with ~prefix:"--" token)
        then
          let tail = String.sub token 2 (String.length token - 2) in
          let tail =
            Option.value
              (Launch_text.drop_prefix ~prefix:"=" tail)
              ~default:tail
          in
          go ((String.sub token 0 2, Some tail) :: acc) rest
        else
          match Launch_text.partition token '=' with
          | name, true, inline -> go ((name, Some inline) :: acc) rest
          | name, false, _ -> (
              match rest with
              | following :: rest' when not (starts_dash following) ->
                  go ((name, Some following) :: acc) rest'
              | _ -> go ((name, None) :: acc) rest))
    | positional -> (List.rev acc, positional)
  in
  go [] tokens

let strip_chars chars s =
  let n = String.length s in
  let i = ref 0 and j = ref n in
  while !i < n && String.contains chars s.[!i] do
    incr i
  done;
  while !j > !i && String.contains chars s.[!j - 1] do
    decr j
  done;
  String.sub s !i (!j - !i)

let refusal preset tokens =
  let agent = Ag.of_preset preset in
  match tokens with
  | [] -> None
  | _ -> (
      let conversation = conversation_options agent in
      let short_options =
        List.filter (fun n -> String.length n = 2 && starts_dash n) conversation
        @ match agent with Codex -> [ "-a"; "-s"; "-c" ] | _ -> []
      in
      let rec all acc = function
        | [] -> acc
        | _ :: rest ->
            let more, positional = option_pairs rest short_options in
            all (acc @ more) positional
      in
      let first, positional = option_pairs tokens short_options in
      let pairs = all first positional in
      let found =
        List.find_map
          (fun (name, value) ->
            if List.mem name (yolo_flags agent) then Some name
            else
              match value with
              | Some v when List.mem (name, v) (yolo_pairs agent) ->
                  Some (name ^ " " ^ v)
              | Some v
                when agent = Codex
                     && (name = "-c" || name = "--config")
                     && v <> "" ->
                  let key, _, setting = Launch_text.partition v '=' in
                  let override =
                    ( strip_chars "\"" (Launch_text.strip key),
                      strip_chars "'"
                        (strip_chars "\"" (Launch_text.strip setting)) )
                  in
                  if List.mem override yolo_overrides then Some (name ^ " " ^ v)
                  else if List.mem name conversation then Some name
                  else None
              | _ -> if List.mem name conversation then Some name else None)
          pairs
      in
      match found with
      | Some r -> Some r
      | None -> List.find_opt (fun t -> List.mem t (subcommands agent)) tokens)
