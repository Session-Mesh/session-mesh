(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module T = Launch_toml

exception Unsupported

let mesh_server_names = [ "mesh-board"; "mesh-work" ]

let loads text =
  match T.loads text with
  | Ok v -> Some v
  | Error T.Invalid -> None
  | Error T.Unsupported -> raise Unsupported

(* _strict_dotted_key *)
let strict_dotted_key key =
  match loads (Launch_text.strip key ^ " = 0") with
  | None -> None
  | Some fields ->
      let rec walk acc = function
        | [ (part, T.Table inner) ] -> walk (part :: acc) inner
        | [ (part, _) ] -> List.rev (part :: acc)
        | _ -> List.rev acc
      in
      Some (walk [] fields)

let dotted_key_exn key =
  match strict_dotted_key key with
  | Some path -> path
  | None -> List.map Launch_text.strip (String.split_on_char '.' key)

let dotted_key key = try Some (dotted_key_exn key) with Unsupported -> None

let toml_value raw =
  match loads ("value = " ^ raw) with
  | Some fields -> (
      match List.assoc_opt "value" fields with
      | Some v -> v
      | None -> raise Unsupported)
  | None -> T.String (Launch_text.strip raw)

let is_cut_inside_quotes key =
  strict_dotted_key key = None
  && (String.contains key '"' || String.contains key '\'')

type override =
  | Root of (string * T.t) list
  | Server of string * string list option * T.t

(* _codex_server_override *)
let server_override value =
  let key, sep, raw = Launch_text.partition value '=' in
  let path =
    if sep && not (is_cut_inside_quotes key) then dotted_key_exn key else []
  in
  match path with
  | "mcp_servers" :: [] -> (
      match toml_value raw with
      | T.Table fields -> Some (Root fields)
      | _ -> None)
  | "mcp_servers" :: name :: rest ->
      Some
        (Server (name, (if rest = [] then None else Some rest), toml_value raw))
  | _ -> None

type token = { words : string list; head : string; separate : bool }

let attached_heads = [ "--config="; "-c="; "-c" ]

let tokens argv =
  let rec go acc = function
    | [] -> List.rev acc
    | (("-c" | "--config") as head) :: value :: rest ->
        go ({ words = [ head; value ]; head; separate = true } :: acc) rest
    | arg :: rest ->
        let head =
          List.find_opt
            (fun h ->
              String.starts_with ~prefix:h arg
              && String.length arg > String.length h)
            attached_heads
        in
        let head = Option.value head ~default:"" in
        go ({ words = [ arg ]; head; separate = false } :: acc) rest
  in
  go [] argv

let value_of token =
  if token.head = "" then None
  else if token.separate then Some (List.nth token.words 1)
  else
    let w = List.hd token.words in
    Some
      (String.sub w (String.length token.head)
         (String.length w - String.length token.head))

let items argv = List.map (fun t -> (t.words, value_of t)) (tokens argv)
let raw_output_key = [ "tui"; "raw_output_mode" ]
let free_keys = [ raw_output_key; [ "model" ] ]

let without_exn ~dotted argv keys =
  List.concat_map
    (fun (words, value) ->
      match value with
      | Some v when String.contains v '=' ->
          if List.mem (dotted (Launch_text.before_equals v)) keys then []
          else words
      | _ -> words)
    (items argv)

let without keys argv =
  without_exn
    ~dotted:(fun k ->
      match dotted_key k with Some p -> p | None -> [ "\000unsupported" ])
    argv keys

let has_control_character v =
  String.exists (fun c -> Char.code c < 0x20 || Char.code c = 0x7f) v

(* The board servers of a command (_codex_servers then _is_board_server). *)
let is_string_list = function
  | T.Array l -> List.for_all (function T.String _ -> true | _ -> false) l
  | _ -> false

let approval_mode = function
  | T.String ("prompt" | "writes") -> true
  | _ -> false

let limit key value =
  match key with
  | "disabled_tools" | "enabled_tools" -> is_string_list value
  | "enabled" -> value = T.Bool false
  | "default_tools_approval_mode" -> approval_mode value
  | _ -> false

(* _user_board_limits(table) is not None *)
let has_user_limits = function
  | T.Table fields -> (
      List.exists (fun (k, v) -> limit k v) fields
      ||
      match List.assoc_opt "tools" fields with
      | Some (T.Table tools) ->
          List.exists
            (fun (_, tool) ->
              match tool with
              | T.Table tool -> (
                  match List.assoc_opt "approval_mode" tool with
                  | Some m -> approval_mode m
                  | None -> false)
              | _ -> false)
            tools
      | _ -> false)
  | _ -> false

let starts_board_executable name command args =
  let executable = name ^ "-mcp" in
  match command with
  | Some (T.String c) when Launch_text.is_abs c ->
      Launch_text.basename c = executable && args = T.Array []
  | Some (T.String "opam") -> (
      match args with
      | T.Array
          [ T.String "exec"; T.String switch; T.String "--"; T.String exe ] -> (
          exe = executable
          &&
          match Launch_text.drop_prefix ~prefix:"--switch=" switch with
          | Some d -> Launch_text.is_abs d
          | None -> false)
      | _ -> false)
  | _ -> false

let is_board_server name server =
  List.mem name mesh_server_names
  ||
  let get k = List.assoc_opt [ k ] server in
  (name = "mesh-notes"
   && match get "command", get "args" with
      | Some (T.String command), Some (T.Array [ T.String "--notes" ]) ->
          Launch_text.is_abs command
          && List.mem (Launch_text.basename command) [ "mesh-board-mcp"; "mesh_board_mcp_main.exe" ]
      | _ -> false)
  ||
  String.length name > 6
  && String.ends_with ~suffix:"-board" name
  && starts_board_executable name (get "command")
       (Option.value (get "args") ~default:(T.Array []))
  && List.for_all
       (fun (k, _) -> List.mem k [ [ "command" ]; [ "args" ]; [ "env_vars" ] ])
       server
  &&
  match get "env_vars" with
  | None -> true
  | Some (T.Array l) ->
      List.exists
        (function
          | T.String s -> String.ends_with ~suffix:"_SESSION_TOKEN" s
          | _ -> false)
        l
  | Some _ -> false

let set k v assoc =
  if List.mem_assoc k assoc then
    List.map (fun (k', v') -> if k' = k then (k, v) else (k', v')) assoc
  else assoc @ [ (k, v) ]

let servers overrides =
  List.fold_left
    (fun servers o ->
      let tables, key =
        match o with
        | Root fields -> (fields, None)
        | Server (name, key, value) -> ([ (name, value) ], key)
      in
      List.fold_left
        (fun servers (name, table) ->
          let server = Option.value (List.assoc_opt name servers) ~default:[] in
          let server =
            match (key, table) with
            | Some k, _ ->
                set (match k with [ one ] -> [ one ] | k -> k) table server
            | None, T.Table fields ->
                List.fold_left (fun s (k, v) -> set [ k ] v s) server fields
            | None, _ -> server
          in
          set name server servers)
        servers tables)
    [] overrides

let rec nest key value =
  match key with [] -> value | k :: rest -> T.Table [ (k, nest rest value) ]

let keep_token board = function
  | None -> true
  | Some (Server (name, key, value)) when List.mem name mesh_server_names -> (
      match key with
      | Some k -> has_user_limits (nest k value)
      | None -> has_user_limits value)
  | Some (Server (name, _, _)) -> not (List.mem name board)
  | Some (Root fields) ->
      let kept =
        List.filter
          (fun (server, table) ->
            if List.mem server mesh_server_names then has_user_limits table
            else not (List.mem server board))
          fields
      in
      kept <> [] || fields = []

let strip_codex_board plain =
  let toks =
    List.map
      (fun t -> (t, Option.bind (value_of t) server_override))
      (tokens plain)
  in
  let composed = servers (List.filter_map snd toks) in
  let board =
    List.filter_map
      (fun (name, server) ->
        if is_board_server name server then Some name else None)
      composed
  in
  List.concat_map
    (fun (t, o) -> if keep_token board o then t.words else [])
    toks

let without_free argv =
  try
    let plain, unreadable =
      List.fold_left
        (fun (plain, unreadable) (words, value) ->
          match value with
          | Some v when has_control_character v ->
              (plain, List.rev_append words unreadable)
          | _ -> (List.rev_append words plain, unreadable))
        ([], []) (items argv)
    in
    without_exn ~dotted:dotted_key_exn
      (strip_codex_board (List.rev plain))
      free_keys
    @ List.rev unreadable
  with Unsupported -> argv

(* ------------------------------------------- agentmcp.inject, Codex side *)

(* Python's == on the tables a strip builds: the kept values are the parsed
   ones, so only the shape and the keys can differ (tables compare as
   mappings) *)
let rec same a b =
  match (a, b) with
  | T.Table x, T.Table y ->
      List.length x = List.length y
      && List.for_all
           (fun (k, v) ->
             match List.assoc_opt k y with Some w -> same v w | None -> false)
           x
  | T.Array x, T.Array y ->
      List.length x = List.length y && List.for_all2 same x y
  | a, b -> compare a b = 0

(* _tool_approvals *)
let tool_approvals = function
  | T.Table tools -> (
      let kept =
        List.filter_map
          (fun (name, tool) ->
            match tool with
            | T.Table fields -> (
                match List.assoc_opt "approval_mode" fields with
                | Some m when approval_mode m ->
                    Some (name, T.Table [ ("approval_mode", m) ])
                | Some _ | None -> None)
            | _ -> None)
          tools
      in
      match kept with [] -> None | kept -> Some (T.Table kept))
  | _ -> None

(* _user_board_limits *)
let user_board_limits = function
  | T.Table fields -> (
      let kept = List.filter (fun (k, v) -> limit k v) fields in
      let kept =
        match
          Option.bind
            (List.assoc_opt "tools" fields)
            (fun tools -> tool_approvals tools)
        with
        | Some approvals -> set "tools" approvals kept
        | None -> kept
      in
      match kept with [] -> None | kept -> Some (T.Table kept))
  | _ -> None

(* _write_override *)
let write_override token key value =
  let text = key ^ "=" ^ T.inline value in
  if token.separate then [ token.head; text ] else [ token.head ^ text ]

(* _current_board_words: only a user's limit on a Mesh server stays *)
let current_board_words token name key value =
  let table = match key with Some k -> nest k value | None -> value in
  match user_board_limits table with
  | None -> []
  | Some kept ->
      if same kept table then token.words
      else write_override token ("mcp_servers." ^ name) kept

(* _codex_token_without_board *)
let token_without_board managed board token = function
  | None -> token.words
  | Some (Server (name, key, value)) when List.mem name managed ->
      current_board_words token name key value
  | Some (Server (name, _, _)) ->
      if List.mem name board then [] else token.words
  | Some (Root fields) -> (
      let kept =
        List.filter_map
          (fun (server, table) ->
            if List.mem server managed then
              Option.map (fun t -> (server, t)) (user_board_limits table)
            else if List.mem server board then None
            else Some (server, table))
          fields
      in
      if same (T.Table kept) (T.Table fields) then token.words
      else
        match kept with
        | [] -> []
        | kept -> write_override token "mcp_servers" (T.Table kept))

let strip_board ?(notes_enabled = false) argv =
  let managed = if notes_enabled then "mesh-notes" :: mesh_server_names else mesh_server_names in
  match
    let toks =
      List.map
        (fun t -> (t, Option.bind (value_of t) server_override))
        (tokens argv)
    in
    let composed = servers (List.filter_map snd toks) in
    let board =
      List.filter_map
        (fun (name, server) ->
          if is_board_server name server then Some name else None)
        composed
    in
    List.concat_map (fun (t, o) -> token_without_board managed board t o) toks
  with
  | words -> Ok words
  | exception Unsupported -> Error `Unsupported

(* _is_mesh_codex_hook: a single command hook running a work-read of any
   installation *)
let is_mesh_hook value =
  let key, sep, raw = Launch_text.partition value '=' in
  match if sep then dotted_key_exn key else [] with
  | [ "hooks"; _ ] -> (
      match toml_value raw with
      | T.Array [ T.Table group ] -> (
          match List.assoc_opt "hooks" group with
          | Some (T.Array [ T.Table hook ]) -> (
              match (List.assoc_opt "type" hook, List.assoc_opt "command" hook) with
              | Some (T.String "command"), Some (T.String command) -> (
                  match Launch_shlex.split command with
                  | Ok [ program; "context"; "--format"; "codex" ] ->
                      Launch_text.is_abs program
                      && Launch_text.basename program = "work-read"
                  | Ok _ | Error _ -> false)
              | _ -> false)
          | _ -> false)
      | _ -> false)
  | _ -> false

let with_project_hooks hooks argv =
  match
    let kept =
      List.concat_map
        (fun (words, value) ->
          match value with
          | Some v when (not (has_control_character v)) && is_mesh_hook v -> []
          | Some _ | None -> words)
        (items argv)
    in
    let taken =
      List.filter_map
        (fun (_, value) ->
          match value with
          | Some v when v <> "" && String.contains v '=' ->
              Some (dotted_key_exn (Launch_text.before_equals v))
          | Some _ | None -> None)
        (items kept)
    in
    let added =
      List.filter
        (fun (event, _) ->
          (not (List.mem [ "hooks" ] taken))
          && not (List.mem [ "hooks"; event ] taken))
        hooks
    in
    kept @ List.concat_map (fun (_, item) -> [ "-c"; item ]) added
  with
  | words -> Ok words
  | exception Unsupported -> Error `Unsupported
