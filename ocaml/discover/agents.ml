(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe
module P = Process_table

type kind = Claude | Codex | Pi | Opencode | Gemini | Agy | Vibe | Copilot

let to_string = function
  | Claude -> "claude" | Codex -> "codex" | Pi -> "pi" | Opencode -> "opencode"
  | Gemini -> "gemini" | Agy -> "agy" | Vibe -> "vibe" | Copilot -> "copilot"

let of_string = function
  | "claude" -> Some Claude | "codex" -> Some Codex | "pi" -> Some Pi | "opencode" -> Some Opencode
  | "gemini" -> Some Gemini | "agy" -> Some Agy | "vibe" -> Some Vibe | "copilot" -> Some Copilot
  | _ -> None

(* `vibe` execs its bundled TUI, vibe-rs *)
let of_process_name = function "vibe-rs" -> Some Vibe | s -> of_string s

let ignore_invalid = Mesh_jsonl_value.drop_invalid_utf8

let basename s =
  match String.rindex_opt s '/' with Some i -> String.sub s (i + 1) (String.length s - i - 1) | None -> s

let ends_with ~suffix s =
  let ls = String.length s and lx = String.length suffix in
  ls >= lx && String.sub s (ls - lx) lx = suffix

let node_script argv =
  List.find_map
    (fun w ->
      let t = ignore_invalid w in
      if String.length t > 0 && t.[0] = '-' then None else Some t)
    (match argv with _ :: rest -> rest | [] -> [])

let is_gemini_script = function Some s -> s <> "" && (let b = basename s in b = "gemini" || b = "gemini.js") | None -> false

let of_argv argv =
  match argv with
  | [] -> None
  | a0 :: rest -> (
      let base = basename (ignore_invalid a0) in
      match of_process_name base with
      | Some k -> Some k
      | None ->
          if base = "node" || base = "nodejs" then
            match rest with
            | a1 :: _
              when (let s = ignore_invalid a1 in
                    ends_with ~suffix:"/pi-coding-agent/dist/cli.js" s
                    || ends_with ~suffix:"/pi-coding-agent/dist/bundle/cli.js" s) ->
                Some Pi
            | _ -> if is_gemini_script (node_script argv) then Some Gemini else None
          else None)

let of_process (st : P.stat) ~cmdline =
  match of_process_name st.comm with Some k -> Some k | None -> of_argv (cmdline ())

let session_agent procs ~cmdline sid =
  let found =
    List.filter_map
      (fun pid ->
        match P.find procs pid with
        | Some st when st.sid = sid -> (
            match of_process st ~cmdline:(fun () -> cmdline pid) with
            | None -> None
            | Some kind -> (
                match P.find procs st.ppid with
                | Some parent
                  when parent.sid = sid && of_process parent ~cmdline:(fun () -> cmdline st.ppid) <> None ->
                    None
                | _ -> Some (pid, kind, st)))
        | _ -> None)
      (P.pids procs)
  in
  match found with
  | [] -> None
  | _ ->
      let tpgid = match P.find procs sid with Some l -> l.tpgid | None -> -1 in
      let sorted =
        List.stable_sort (fun (p1, _, (s1 : P.stat)) (p2, _, (s2 : P.stat)) -> compare (s1.pgrp <> tpgid, p1) (s2.pgrp <> tpgid, p2)) found
      in
      let pid, kind, _ = List.hd sorted in
      Some (pid, kind)

let foreground procs sid =
  match P.find procs sid with
  | None -> sid
  | Some leader -> if P.find procs leader.tpgid <> None then leader.tpgid else sid

let hex c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')
let alnum c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')

let is_uuid s =
  String.length s = 36
  && List.for_all Fun.id (List.init 36 (fun i -> if i = 8 || i = 13 || i = 18 || i = 23 then s.[i] = '-' else hex s.[i]))

let is_opencode_id s =
  let n = String.length s in
  n >= 12 && n <= 64 && String.sub s 0 4 = "ses_" && String.for_all alnum (String.sub s 4 (n - 4))

let is_agy_id s =
  let n = String.length s in
  n >= 8 && n <= 64 && alnum s.[0] && String.for_all (fun c -> alnum c || c = '_' || c = '-') (String.sub s 1 (n - 1))

let split_eq w =
  match String.index_opt w '=' with
  | Some i -> (String.sub w 0 i, Some (String.sub w (i + 1) (String.length w - i - 1)))
  | None -> (w, None)

let starts_with ~prefix s = String.length s >= String.length prefix && String.sub s 0 (String.length prefix) = prefix

let nth words i = if i < List.length words then List.nth words i else ""

let first_some words f =
  let rec go i = function [] -> None | w :: rest -> ( match f i w with Some v -> Some v | None -> go (i + 1) rest) in
  go 0 words

let argv_opencode_session argv =
  let words = List.map ignore_invalid argv in
  first_some words (fun i w ->
      let value =
        if w = "-s" || w = "--session" then nth words (i + 1)
        else if starts_with ~prefix:"--session=" w then snd (Option.get (Some (split_eq w))) |> Option.value ~default:""
        else ""
      in
      if is_opencode_id value then Some value else None)

let argv_copilot_session argv =
  let words = List.map ignore_invalid argv in
  first_some words (fun i w ->
      let name, eq = split_eq w in
      if not (List.mem name [ "--resume"; "--session-id"; "-r" ]) then None
      else
        let value = match eq with Some v -> v | None -> nth words (i + 1) in
        if is_uuid value then Some value else None)

let argv_vibe_session argv =
  let words = List.map ignore_invalid argv in
  first_some words (fun i w ->
      let value =
        if starts_with ~prefix:"--resume=" w then Option.value (snd (split_eq w)) ~default:""
        else if w = "--resume" then nth words (i + 1)
        else ""
      in
      if is_uuid value then Some value else None)

let guessed_sources = [ "cwd_unique"; "history_cwd" ]
let launch_sources = [ "argv_resume" ]

let guessed = function
  | `String s -> List.mem s guessed_sources || starts_with ~prefix:"unique_" s
  | _ -> false

let drop_duplicate_guessed_ids descriptions =
  let agent d = match Jx.get "agent" d with `Assoc _ as a when Jx.truthy (Jx.get "session_id" a) -> Some a | _ -> None in
  let agents = List.filter_map agent descriptions in
  let sid a = Jx.get "session_id" a and src a = Jx.get "identity_source" a in
  let count p x = List.length (List.filter (fun a -> p a && sid a = x) agents) in
  let launched x = List.exists (fun a -> (match src a with `String s -> List.mem s launch_sources | _ -> false) && sid a = x) agents in
  let exact x = List.exists (fun a -> (not (guessed (src a))) && sid a = x) agents in
  let drop a =
    let x = sid a in
    let guess = guessed (src a) in
    (guess && (exact x || count (fun a -> guessed (src a)) x > 1)) || (launched x && count (fun _ -> true) x > 1)
  in
  (* the decisions are taken on the original agents, as Python computes its
     counters before it edits any of them *)
  List.map
    (fun d ->
      match agent d with
      | Some a when drop a ->
          Jx.set "agent" (Jx.set "identity_source" `Null (Jx.set "session_id" `Null a)) d
      | _ -> d)
    descriptions
