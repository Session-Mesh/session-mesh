(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe
module T = Mesh_python_text

let json_line line =
  match
    Mesh_jsonl_value.decode
      { Mesh_jsonl_value.max_bytes = max_int; max_depth = 1000; invalid_utf8 = Drop }
      line
  with
  | Ok j -> Some j
  | Error _ -> None

(* ------------------------------------------------------------ str(value) *)

let rec py_repr = function
  | `Null -> "None"
  | `Bool true -> "True"
  | `Bool false -> "False"
  | `Int n -> string_of_int n
  | `Intlit s -> s
  | `Float f -> Py_json.float_repr f
  | `String s -> T.repr s
  | `List l -> "[" ^ String.concat ", " (List.map py_repr l) ^ "]"
  | `Assoc l -> "{" ^ String.concat ", " (List.map (fun (k, v) -> T.repr k ^ ": " ^ py_repr v) l) ^ "}"
  | `Tuple _ | `Variant _ -> "None"

let py_str = function `String s -> s | v -> py_repr v

(* ------------------------------------------------------------- helpers *)

let get = Jx.get
let truthy = Jx.truthy
let is_dict = function `Assoc _ -> true | _ -> false
let clip = T.clip ?max:None
let strip = T.unicode_strip

let non_empty s = if s = "" then None else Some s

(* ------------------------------------------------------------ Claude *)

let tool_arg_keys = [ "command"; "file_path"; "path"; "pattern"; "url"; "query"; "description"; "prompt" ]

let claude_said content =
  match content with
  | `String s -> non_empty (strip s)
  | `List (_ :: _ as l) -> (
      let b = List.nth l (List.length l - 1) in
      if not (is_dict b) then None
      else
        match get "type" b with
        | `String "text" -> ( match get "text" b with `String s -> non_empty (strip s) | _ -> None)
        | `String "tool_use" -> (
            let args = match get "input" b with `Assoc _ as a -> a | _ -> `Assoc [] in
            let question =
              match get "questions" args with
              | `List (q :: _) when is_dict q && truthy (get "question" q) -> Some (get "question" q)
              | _ -> None
            in
            match question with
            | Some q -> Some ("\xe2\x9d\x93 " ^ py_str q)
            | None ->
                let arg =
                  match List.find_opt (fun k -> truthy (get k args)) tool_arg_keys with
                  | Some k -> py_str (get k args)
                  | None -> ""
                in
                let name = match get "name" b with v when truthy v -> py_str v | _ -> "tool" in
                Some ("\xe2\x9a\x99 " ^ name ^ if arg <> "" then " \xc2\xb7 " ^ arg else ""))
        | _ -> None)
  | _ -> None

let claude_choices content =
  match content with
  | `List (_ :: _ as l) -> (
      let b = List.nth l (List.length l - 1) in
      if not (is_dict b) then None
      else
        let args = match get "input" b with `Assoc _ as a -> a | _ -> `Assoc [] in
        match get "questions" args with
        | `List [ q ] when get "type" b = `String "tool_use" && get "name" b = `String "AskUserQuestion" ->
            let q = if is_dict q then q else `Assoc [] in
            let opts = match get "options" q with `List o -> o | _ -> [] in
            let labels = List.filter_map (fun o -> if is_dict o then Some (get "label" o) else None) opts in
            if
              truthy (get "multiSelect" q)
              || List.length labels < 2
              || not (List.for_all (function `String s -> not (T.is_blank s) | _ -> false) labels)
            then None
            else Some (List.map (function `String s -> T.clip ~max:40 s | _ -> "") labels)
        | _ -> None)
  | _ -> None

let claude_ask content =
  match claude_choices content with
  | None -> None
  | Some choices -> (
      match content with
      | `List l -> (
          match get "id" (List.nth l (List.length l - 1)) with
          | `String id when id <> "" -> Some (id, choices)
          | _ -> None)
      | _ -> None)

let claude ~lines ~mtime =
  let title = ref `Null and last = ref None and here = ref `Null and said = ref None in
  let ask = ref None and ask_msg = ref `Null and msg_tools = ref [] in
  List.iter
    (fun line ->
      match json_line line with
      | Some (`Assoc _ as d) ->
          let t = get "type" d in
          let sidechain = truthy (get "isSidechain" d) in
          let message = get "message" d in
          if t = `String "assistant" && (not sidechain) && is_dict message then (
            let content = get "content" message in
            (match claude_said content with Some s -> said := Some s | None -> ());
            let id = get "id" message in
            if (not (truthy id)) || id <> !ask_msg then (
              ask_msg := id;
              msg_tools := []);
            (match content with
            | `List blocks ->
                msg_tools :=
                  !msg_tools
                  @ List.filter_map
                      (fun b -> if is_dict b && get "type" b = `String "tool_use" then Some (get "name" b) else None)
                      blocks
            | _ -> ());
            ask := claude_ask content)
          else if t = `String "user" && not sidechain then ask := None;
          if (not sidechain) && truthy (get "cwd" d) then here := get "cwd" d;
          (match t with
          | `String ("summary" | "custom-title" | "ai-title") ->
              let pick = List.find_opt truthy [ get "customTitle" d; get "aiTitle" d; get "summary" d ] in
              title := Option.value pick ~default:!title
          | `String "user" when (not (truthy (get "isMeta" d))) && (not sidechain) && is_dict message -> (
              let c = get "content" message in
              let c =
                match c with
                | `List l ->
                    `String
                      (String.concat " "
                         (List.filter_map
                            (fun x ->
                              if is_dict x && get "type" x = `String "text" then
                                match get "text" x with `String s -> Some s | `Null -> Some "" | _ -> None
                              else None)
                            l))
                | c -> c
              in
              match c with
              | `String s ->
                  let continued = "This session is being continued" in
                  let i = T.lstrip_index s in
                  if
                    (not (T.is_blank s))
                    && (not (i < String.length s && s.[i] = '<'))
                    && not (String.length s >= String.length continued && String.sub s 0 (String.length continued) = continued)
                  then last := Some s
              | _ -> ())
          | _ -> ())
      | _ -> ())
    lines;
  let ask =
    match !ask with Some _ when !msg_tools <> [ `String "AskUserQuestion" ] -> None | a -> a
  in
  let opt_clip = function Some s -> `String (clip s) | None -> `Null in
  `Assoc
    [ ("title", !title);
      ("last", (match !last with Some s when s <> "" -> opt_clip (Some s) | _ -> `Null));
      ("updated", `Float mtime); ("cwd", !here);
      ("said", (match !said with Some s -> `String (clip s) | None -> `Null));
      ("choices", match ask with Some (_, c) -> `List (List.map (fun s -> `String s) c) | None -> `Null);
      ("ask_id", match ask with Some (id, _) -> `String id | None -> `Null) ]

(* ------------------------------------------------------------- Codex *)

let text_blocks = function
  | `List l ->
      strip
        (String.concat " "
           (List.filter_map
              (fun b -> if is_dict b then match get "text" b with `String s -> Some s | _ -> None else None)
              l))
  | _ -> ""

let codex_reply ~kind p =
  let sub = get "type" p in
  let text =
    match (kind, sub) with
    | `String "event_msg", `String "agent_message" -> Some (get "message" p)
    | `String "event_msg", `String "item_completed" ->
        let item = get "item" p in
        Some (if is_dict item && get "type" item = `String "AgentMessage" then `String (text_blocks (get "content" item)) else `Null)
    | `String "event_msg", `String "task_complete" -> Some (get "last_agent_message" p)
    | `String "response_item", `String "message" when get "role" p = `String "assistant" -> Some (`String (text_blocks (get "content" p)))
    | _ -> None
  in
  match text with Some (`String s) -> non_empty (strip s) | _ -> None

let codex ~lines ~mtime =
  let last = ref None and here = ref `Null and said = ref None in
  List.iter
    (fun line ->
      match json_line line with
      | Some (`Assoc _ as d) when is_dict (get "payload" d) ->
          let p = get "payload" d in
          let kind = get "type" d in
          (match codex_reply ~kind p with Some s -> said := Some s | None -> ());
          (match (kind, get "cwd" p) with
          | `String "turn_context", `String c when c <> "" -> here := `String c
          | _ -> ());
          if kind = `String "response_item" && get "type" p = `String "message" && get "role" p = `String "user" then (
            let t = text_blocks (get "content" p) in
            let starts p' = String.length t >= String.length p' && String.sub t 0 (String.length p') = p' in
            if t <> "" && (not (starts "<")) && not (starts "# AGENTS") then last := Some t)
      | _ -> ())
    lines;
  `Assoc
    [ ("last", (match !last with Some s -> `String (clip s) | None -> `Null)); ("updated", `Float mtime);
      ("cwd", !here); ("status", `Null);
      ("said", match !said with Some s -> `String (clip s) | None -> `Null) ]
