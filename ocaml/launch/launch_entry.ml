(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module R = Launch_agent.Resumable

let basename = Launch_text.basename

let node_entry : R.t -> string list option = function
  | Claude -> Some [ "@anthropic-ai"; "claude-code"; "cli.js" ]
  | Opencode -> Some [ "opencode-ai"; "bin"; "opencode" ]
  | Gemini -> Some [ "@google"; "gemini-cli"; "bundle"; "gemini.js" ]
  | Codex | Agy | Copilot | Vibe -> None

let package : R.t -> string option = function
  | Claude -> Some "@anthropic-ai/claude-code"
  | Opencode -> Some "opencode-ai"
  | Gemini -> Some "@google/gemini-cli"
  | Codex | Agy | Copilot | Vibe -> None

let last k l =
  let n = List.length l in
  List.filteri (fun i _ -> i >= n - k) l

let is_node_entry want script =
  String.starts_with ~prefix:"/" script
  && last (List.length want) (String.split_on_char '/' script) = want

let version_char = function
  | '0' .. '9' | 'A' .. 'Z' | 'a' .. 'z' | '.' | '_' | '-' -> true
  | _ -> false

let is_package name spec =
  spec = name
  ||
  match Launch_text.drop_prefix ~prefix:(name ^ "@") spec with
  | Some v -> v <> "" && String.for_all version_char v
  | None -> false

(* Python's \d on str: a Unicode decimal digit (Nd), as of Unicode 15.0
   (Python 3.12, the interpreter of the release and of CI). *)
let is_decimal u =
  Uucp.Gc.general_category u = `Nd
  &&
  match Uucp.Age.age u with
  | `Version (major, minor) -> major < 15 || (major = 15 && minor = 0)
  | `Unassigned -> false

let digits_then s i =
  (* \d+ from byte i: the index after the run, if it is not empty *)
  let n = String.length s in
  let rec go j =
    if j >= n then j
    else
      let d = String.get_utf_8_uchar s j in
      if Uchar.utf_decode_is_valid d && is_decimal (Uchar.utf_decode_uchar d)
      then go (j + Uchar.utf_decode_length d)
      else j
  in
  let j = go i in
  if j = i then None else Some j

let version s =
  let dot i =
    if i < String.length s && s.[i] = '.' then Some (i + 1) else None
  in
  match
    Option.bind
      (Option.bind
         (Option.bind (Option.bind (digits_then s 0) dot) (digits_then s))
         dot)
      (digits_then s)
  with
  | Some j -> j = String.length s
  | None -> false

let rec drop_runner_flags = function
  | ("-y" | "--yes") :: rest -> drop_runner_flags rest
  | rest -> rest

let entry_args (kind : R.t) argv =
  match (kind, argv) with
  | _, [] -> None
  | Codex, _ -> Mesh_agent_codex_argv.entry_args argv
  | _, first_word :: rest -> (
      let first = basename first_word in
      if first = R.to_string kind || (kind = Vibe && first = "vibe-rs") then
        Some rest
      else if
        kind = Claude
        && String.starts_with ~prefix:"/" first_word
        && version first
        &&
        match List.rev (String.split_on_char '/' first_word) with
        | _ :: v :: c :: _ -> [ c; v ] = [ "claude"; "versions" ]
        | _ -> false
      then Some rest
      else
        let node = first = "node" || first = "nodejs" in
        match (node, node_entry kind, rest) with
        | true, Some want, script :: after when is_node_entry want script ->
            Some after
        | _ -> (
            let gemini =
              if kind = Gemini && node then
                let rec skip = function
                  | w :: r when String.starts_with ~prefix:"-" w -> skip r
                  | r -> r
                in
                match skip rest with
                | script :: after
                  when String.starts_with ~prefix:"/" script
                       && (basename script = "gemini"
                          || basename script = "gemini.js") ->
                    Some after
                | _ -> None
              else None
            in
            match gemini with
            | Some _ -> gemini
            | None -> (
                if first <> "npx" && first <> "bunx" then None
                else
                  match (drop_runner_flags rest, package kind) with
                  | spec :: after, Some name when is_package name spec ->
                      Some after
                  | _ -> None)))

let shell_command_index = function
  | [] -> None
  | first :: rest ->
      if not (List.mem (basename first) [ "sh"; "bash"; "dash"; "zsh" ]) then
        None
      else
        let total = List.length rest + 1 in
        let rec go i = function
          | [] -> None
          | word :: more ->
              if
                (not (String.starts_with ~prefix:"-" word))
                || String.starts_with ~prefix:"--" word
              then None
              else if
                String.contains (String.sub word 1 (String.length word - 1)) 'c'
                && i + 1 < total
              then Some (i + 1)
              else go (i + 1) more
        in
        go 1 rest
