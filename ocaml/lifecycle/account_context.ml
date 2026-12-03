(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Py = Lifecycle_py

type json = Yojson.Safe.t
type kind = Codex | Claude

let kind_of_string = function "codex" -> Some Codex | "claude" -> Some Claude | _ -> None
let kind_name = function Codex -> "codex" | Claude -> "claude"
let root_variable = function Codex -> "CODEX_HOME" | Claude -> "CLAUDE_CONFIG_DIR"
let directory = function Codex -> ".codex" | Claude -> ".claude"

let overrides = function
  | Codex -> [ "OPENAI_API_KEY"; "CODEX_API_KEY"; "CODEX_ACCESS_TOKEN"; "OPENAI_BASE_URL" ]
  | Claude ->
      [
        "ANTHROPIC_API_KEY";
        "ANTHROPIC_AUTH_TOKEN";
        "CLAUDE_CODE_OAUTH_TOKEN";
        "CLAUDE_CODE_OAUTH_REFRESH_TOKEN";
        "CLAUDE_CODE_USE_BEDROCK";
        "CLAUDE_CODE_USE_VERTEX";
        "CLAUDE_CODE_USE_FOUNDRY";
        "AWS_BEARER_TOKEN_BEDROCK";
        "ANTHROPIC_FOUNDRY_API_KEY";
        "ANTHROPIC_BASE_URL";
      ]

type unbound =
  | Agent_unavailable
  | Not_identifiable
  | Folder_not_absolute
  | Home_not_absolute
  | Invalid_folder
  | Different_owner
  | Identity_changed
  | Duplicate_keys
  | Environment_unavailable

let unbound_message = function
  | Agent_unavailable -> "Agent process is unavailable"
  | Not_identifiable -> "Default account environment is not identifiable"
  | Folder_not_absolute -> "Default account folder is not absolute"
  | Home_not_absolute -> "Default home folder is not absolute"
  | Invalid_folder -> "Invalid default account folder"
  | Different_owner -> "Agent process has a different owner"
  | Identity_changed -> "Agent process identity changed"
  | Duplicate_keys -> "Agent environment has duplicate keys"
  | Environment_unavailable -> "Agent environment is unavailable"

let profile_environment_keys k =
  match kind_of_string k with Some k -> Ok (root_variable k, overrides k) | None -> Error Agent_unavailable

type context = { root : string; context_revision : string; claude_home : string option }

let env_get environ k = match List.assoc_opt k environ with Some v -> v | None -> ""
let is_abs s = String.length s > 0 && s.[0] = '/'
let join a b = if a = "" || String.ends_with ~suffix:"/" a then a ^ b else a ^ "/" ^ b

let default_context k environ =
  match kind_of_string k with
  | None -> Error Not_identifiable
  | Some kind ->
      if List.exists (fun n -> env_get environ n <> "") (overrides kind) then Error Not_identifiable
      else
        let home = env_get environ "HOME" and value = env_get environ (root_variable kind) in
        if value <> "" && not (is_abs value) then Error Folder_not_absolute
        else if value = "" && not (is_abs home) then Error Home_not_absolute
        else
          let root = if value <> "" then value else join home (directory kind) in
          (* Python encodes the root as UTF-8 and raises on undecodable bytes: refused here. *)
          if String.contains root '\000' || not (String.is_valid_utf_8 root) then Error Invalid_folder
          else
            let identity =
              if kind = Claude then
                "mesh-default-v2\000claude\000" ^ root ^ "\000" ^ (if value = "" then "implicit" else "explicit")
              else "mesh-default-v1\000" ^ kind_name kind ^ "\000" ^ root
            in
            let digest = Digestif.SHA256.(to_hex (digest_string identity))
            in
            Ok { root; context_revision = digest; claude_home = (if kind = Claude && value = "" then Some home else None) }

(* bytes.split(): runs of ASCII whitespace separate fields. *)
let ascii_fields s =
  String.split_on_char ' '
    (String.map (function '\t' | '\n' | '\r' | '\x0b' | '\x0c' -> ' ' | c -> c) s)
  |> List.filter (( <> ) "")

let start_time stat =
  match String.rindex_opt stat ')' with
  | None -> None
  | Some i -> List.nth_opt (ascii_fields (String.sub stat (i + 1) (String.length stat - i - 1))) 19

let environment raw ~selected =
  let parts = String.split_on_char '\000' raw in
  List.fold_left
    (fun acc part ->
      match acc with
      | Error _ -> acc
      | Ok values -> (
          match String.index_opt part '=' with
          | None -> acc
          | Some i ->
              let name = String.sub part 0 i in
              if not (List.mem name selected) then acc
              else if List.mem_assoc name values then Error Duplicate_keys
              else Ok (values @ [ (name, String.sub part (i + 1) (String.length part - i - 1)) ])))
    (Ok []) parts

type binding = { pid : int; process_start : string }
type stat = { uid : int; dev : int; ino : int; is_dir : bool }
type fs_error = Not_found | Other

module type PROC = sig
  val euid : unit -> int
  val stat : string -> (stat, fs_error) result
  val read : string -> max:int -> (string, fs_error) result
  val list_dir : string -> (string list, fs_error) result
end

let max_environ = 2_000_000

module Make (P : PROC) = struct
  exception Unavailable

  let ok = function Ok v -> v | Error _ -> raise Unavailable
  let is_ascii s = String.for_all (fun c -> Char.code c < 128) s

  (* process_environment, with the pid as Python's str(int(name)). *)
  let environment_of ~proc_root ~pid_text ~pid ~selected =
    if pid <= 0 then Error Agent_unavailable
    else
      let folder = proc_root ^ "/" ^ pid_text in
      try
        if (ok (P.stat folder)).uid <> P.euid () then Error Different_owner
        else
          let started () =
            match start_time (ok (P.read (folder ^ "/stat") ~max:max_int)) with Some s -> s | None -> raise Unavailable
          in
          let first = started () in
          let raw = ok (P.read (folder ^ "/environ") ~max:(max_environ + 1)) in
          if String.length raw > max_environ || first <> started () || (ok (P.stat folder)).uid <> P.euid () then
            Error Identity_changed
          else
            match environment raw ~selected with
            | Error e -> Error e
            | Ok values ->
                if not (is_ascii first) then Error Environment_unavailable
                else Ok (values, { pid; process_start = first })
      with Unavailable -> Error Environment_unavailable

  let process_environment ~proc_root ~pid ~selected =
    environment_of ~proc_root ~pid_text:(string_of_int pid) ~pid ~selected

  let process_default_context ~proc_root ~kind ~pid =
    match kind_of_string kind with
    | None -> Error Agent_unavailable
    | Some k -> (
        let keys = ("HOME" :: root_variable k :: overrides k) in
        match process_environment ~proc_root ~pid ~selected:keys with
        | Error e -> Error e
        | Ok (values, binding) -> Result.map (fun c -> (c, binding)) (default_context kind values))

  exception Not_idle

  let exited process =
    match P.read (process ^ "/stat") ~max:max_int with
    | Ok text -> (
        let tail = match String.rindex_opt text ')' with Some i -> String.sub text (i + 1) (String.length text - i - 1) | None -> text in
        match ascii_fields tail with ("Z" | "X") :: _ -> true | _ -> false)
    | Error Not_found -> ( match P.stat process with Error Not_found -> true | Ok _ -> false | Error Other -> raise Not_idle)
    | Error Other -> raise Not_idle

  let strip s =
    let ws = function ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c' -> true | _ -> false in
    let n = String.length s in
    let i = ref 0 and j = ref n in
    while !i < n && ws s.[!i] do incr i done;
    while !j > !i && ws s.[!j - 1] do decr j done;
    String.sub s !i (!j - !i)

  let decimal s = s <> "" && String.for_all (function '0' .. '9' -> true | _ -> false) s

  let canonical s =
    let n = String.length s in
    let i = ref 0 in
    while !i < n - 1 && s.[!i] = '0' do incr i done;
    String.sub s !i (n - !i)

  let opencode_profiles_idle ~proc_root ~roots =
    try
      let stats = List.map (fun r -> match P.stat r with Ok s -> s | Error _ -> raise Not_idle) roots in
      let identities = List.map (fun s -> (s.dev, s.ino)) stats in
      let names = match P.list_dir proc_root with Ok l -> l | Error _ -> raise Not_idle in
      List.iter
        (fun name ->
          if decimal name then
            let process = proc_root ^ "/" ^ name in
            let candidate =
              match P.stat process with
              | Error Not_found -> false
              | Error Other -> raise Not_idle
              | Ok s -> (
                  if s.uid <> P.euid () then false
                  else
                    match P.read (process ^ "/comm") ~max:max_int with
                    | Error Not_found -> false
                    | Error Other -> raise Not_idle
                    | Ok comm -> strip comm = "opencode")
            in
            if candidate then
              let pid_text = canonical name in
              let pid = match int_of_string_opt pid_text with Some p -> p | None -> max_int in
              match
                environment_of ~proc_root ~pid_text ~pid ~selected:[ "XDG_DATA_HOME"; "HOME"; "OPENCODE_DB" ]
              with
              | Error _ -> if exited process then () else raise Not_idle
              | Ok (values, _) ->
                  if env_get values "OPENCODE_DB" <> "" then raise Not_idle;
                  let home = env_get values "HOME" in
                  let root =
                    match env_get values "XDG_DATA_HOME" with "" -> join (join home ".local") "share" | x -> x
                  in
                  if not (is_abs root) then (if not (exited process) then raise Not_idle)
                  else
                    match P.stat root with
                    | Error Not_found -> ()
                    | Error Other -> raise Not_idle
                    | Ok info -> if (not info.is_dir) || List.mem (info.dev, info.ino) identities then raise Not_idle)
        names;
      true
    with Not_idle -> false

  let opencode_resume_peer_matches ~proc_root ~identity ~observed ~shell_pid ~profile_environment ~unset =
    let get = Py.get observed in
    let pgrp = get "pgrp" in
    let shape =
      Py.equal (get "pid") (`Int identity.pid)
      && Py.equal (get "sid") shell_pid
      && Py.equal (get "comm") (`String "opencode")
      && (match pgrp with `Int p -> p > 0 | _ -> false)
      && Py.equal pgrp (get "tpgid")
      && Py.equal (get "incarnation") (`String identity.process_start)
    in
    shape
    &&
    match
      process_environment ~proc_root ~pid:identity.pid ~selected:(List.map fst profile_environment @ unset)
    with
    | Error _ -> false
    | Ok (values, current) ->
        current = identity
        && List.for_all (fun (k, v) -> List.assoc_opt k values = Some v) profile_environment
        && not (List.exists (fun k -> env_get values k <> "") unset)
end

let session_ok s =
  String.length s > 4
  && String.sub s 0 4 = "ses_"
  && Py.fullmatch_class
       (function 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' -> true | _ -> false)
       ~min:1 ~max:96 (String.sub s 4 (String.length s - 4))

let route_report wire =
  if String.length wire > 256 || not (String.ends_with ~suffix:"\n" wire) then None
  else
    match Py.decode wire with
    | Some (`Assoc pairs) when List.length pairs = 2 && List.mem_assoc "session" pairs && List.mem_assoc "activity" pairs
      -> (
        match (List.assoc "session" pairs, List.assoc "activity" pairs) with
        | `String s, `Null when session_ok s -> Some (s, None)
        | `String s, `String (("idle" | "running" | "pending") as a) when session_ok s -> Some (s, Some a)
        | _ -> None)
    | _ -> None

let resume_report_matches ~operation ~conversation wire =
  String.length wire <= 512
  &&
  match Py.decode wire with
  | Some v -> Py.equal v (`Assoc [ ("operation", `String operation); ("session", `String conversation) ])
  | None -> false
