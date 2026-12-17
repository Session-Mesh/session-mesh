(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module J = Launch_json
module Ag = Launch_agent.Agent

type error = Pi_mcp_disabled | Unreadable_board_config

let message = function
  | Pi_mcp_disabled -> "Pi MCP disabled by the command"
  | Unreadable_board_config ->
      "a board configuration of the command is read differently by Mesh's JSON or TOML reader"

let ( let* ) = Result.bind
let mesh_server_names = [ "mesh-board"; "mesh-work"; "mesh-notes" ]

(* agentmcp._starts_board_executable *)
let starts_board_executable name command args =
  let executable = name ^ "-mcp" in
  match command with
  | Some (J.String c) when Launch_text.is_abs c ->
      Launch_text.basename c = executable && args = J.List []
  | Some (J.String "opam") -> (
      match args with
      | J.List [ J.String "exec"; J.String switch; J.String "--"; J.String exe ] -> (
          exe = executable
          &&
          match Launch_text.drop_prefix ~prefix:"--switch=" switch with
          | Some d -> Launch_text.is_abs d
          | None -> false)
      | _ -> false)
  | _ -> false

(* agentmcp._is_board_server(name, server), Claude's (codex=False) *)
let claude_board_server name server =
  List.mem name mesh_server_names
  ||
  match server with
  | J.Object fields ->
      let get k = List.assoc_opt k fields in
      String.length name > String.length "-board"
      && String.ends_with ~suffix:"-board" name
      && starts_board_executable name (get "command")
           (Option.value (get "args") ~default:(J.List []))
      && List.for_all (fun (k, _) -> k = "command" || k = "args") fields
  | _ -> false

(* _claude_without_board: [Ok None] when only board servers remained to drop.
   A value Python's json.loads reads and the strict decoder refuses is
   refused: keeping it could keep another installation's board. *)
let claude_without_board value =
  match J.decode value with
  | Error e when J.python_may_read e -> Error Unreadable_board_config
  | Error _ -> Ok (Some value)
  | Ok (J.Object fields) -> (
      match List.assoc_opt "mcpServers" fields with
      | Some (J.Object servers) ->
          let kept = List.filter (fun (name, s) -> not (claude_board_server name s)) servers in
          if List.length kept = List.length servers then Ok (Some value)
          else if kept = [] && List.map fst fields = [ "mcpServers" ] then Ok None
          else
            Ok
              (Some
                 (J.encode ~ensure_ascii:false J.Compact
                    (J.Object
                       (List.map
                          (fun (k, v) -> if k = "mcpServers" then (k, J.Object kept) else (k, v))
                          fields))))
      | Some _ | None -> Ok (Some value))
  | Ok _ -> Ok (Some value)

let all_values f values =
  List.fold_left
    (fun acc v ->
      let* acc = acc in
      let* r = f v in
      Ok (match r with Some v -> v :: acc | None -> acc))
    (Ok []) values
  |> Result.map List.rev

(* _strip_claude_board: --mcp-config takes several values; the flag stays when
   a value remains, or when it had none *)
let strip_claude_board argv =
  let prefix = "--mcp-config=" in
  let rec go acc = function
    | [] -> Ok (List.rev acc)
    | "--mcp-config" :: rest ->
        let rec values taken = function
          | v :: rest when not (String.starts_with ~prefix:"-" v) -> values (v :: taken) rest
          | rest -> (List.rev taken, rest)
        in
        let given, rest = values [] rest in
        let* kept = all_values claude_without_board given in
        if kept <> [] || given = [] then go (List.rev_append ("--mcp-config" :: kept) acc) rest
        else go acc rest
    | arg :: rest when String.starts_with ~prefix arg -> (
        let p = String.length prefix in
        let* value = claude_without_board (String.sub arg p (String.length arg - p)) in
        match value with Some v -> go ((prefix ^ v) :: acc) rest | None -> go acc rest)
    | arg :: rest -> go (arg :: acc) rest
  in
  go [] argv

let unsupported = function Ok v -> Ok v | Error `Unsupported -> Error Unreadable_board_config

let rec has_builtin_mcp = function
  | "-e" :: "builtin:mcp" :: _ -> true
  | _ :: rest -> has_builtin_mcp rest
  | [] -> false

let inject install (kind : Ag.t) argv =
  match kind with
  | Claude -> (
      let* kept = strip_claude_board argv in
      match Launch_plan.claude_mcp_config (Launch_install.servers install Ag.Claude) with
      | Some config -> Ok (kept @ [ "--mcp-config"; config ])
      | None -> Ok kept)
  | Codex ->
      let* kept = unsupported (Launch_codex_config.strip_board ~notes_enabled:(Launch_install.notes_enabled install) argv) in
      let items = Launch_plan.codex_items (Launch_install.servers install Ag.Codex) in
      let hooks =
        List.map
          (fun (h : Launch_install.hook) -> (h.event, Launch_plan.codex_hook_item install h))
          (Launch_install.project_hooks install Ag.Codex)
      in
      unsupported
        (Launch_codex_config.with_project_hooks hooks
           (kept @ List.concat_map (fun item -> [ "-c"; item ]) items))
  | Opencode | Gemini | Agy | Vibe | Copilot -> Ok argv
  | Pi ->
      if List.mem "--no-mcp" argv then Error Pi_mcp_disabled
      else if has_builtin_mcp argv then Ok argv
      else Ok (argv @ [ "-e"; "builtin:mcp" ])
