(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module J = Launch_json
module V = Launch_argv
module G = Launch_grammar
module R = Launch_agent.Resumable

module Arg = struct
  type t =
    | Program of Launch_agent.Agent.t
    | Flag of V.flag
    | Bypass of V.bypass
    | Resume_equals of V.conversation
    | Conversation of V.conversation
    | Value of V.value
    | Saved of string

  let program p = Program p
  let flag f = Flag f
  let value v = Value v
  let bypass b = Bypass b
  let resume_equals c = Resume_equals c
  let conversation_arg c = Conversation c
  let saved words = List.map (fun w -> Saved w) words

  let preset_bypass : Launch_agent.Preset.t -> t list = function
    | Codex_yolo -> [ Bypass Yolo ]
    | Claude | Codex | Opencode | Agy | Copilot | Gemini | Pi | Vibe -> []

  let word = function
    | Program p -> Launch_agent.Agent.to_string p
    | Flag f -> V.flag_word f
    | Bypass b -> V.bypass_word b
    | Resume_equals c -> "--resume=" ^ V.conversation_text c
    | Conversation c -> V.conversation_text c
    | Value v -> V.value_word v
    | Saved w -> w

  let render args = List.map word args
end

module A = Arg

type install = Launch_install.t
type fs = Launch_fs.t
type error = Refused of G.error | Home_unknown | Strict_json of J.error

let message = function
  | Refused e -> G.message e
  | Home_unknown -> "Could not determine home directory."
  | Strict_json e ->
      Printf.sprintf
        "the command holds a JSON value Python reads and Mesh cannot read \
         strictly (%s): refused rather than kept as it is"
        (J.error_message e)

let ( let* ) = Result.bind
let refused r = Result.map_error (fun e -> Refused e) r

(* Claude's settings: _mesh_hooks, _settings_object, _merged_settings. *)

exception Home
exception Strict of J.error

(* A strict decode error where Python's json.loads may still read a value:
   refuse (Strict) rather than take the text as "not JSON" and keep it. *)
let decode_or_refuse text =
  match J.decode text with
  | Ok v -> Some v
  | Error e when J.python_may_read e -> raise (Strict e)
  | Error _ -> None

let command_hook command timeout =
  J.Object
    [
      ( "hooks",
        J.List
          [
            J.Object
              [
                ("type", J.String "command");
                ("command", J.String command);
                ("timeout", timeout);
              ];
          ] );
    ]

let mesh_hooks install =
  let timeout = Launch_install.claude_timeout install in
  let state =
    List.map
      (fun event ->
        ( event,
          [
            command_hook
              (Launch_shlex.quote (Launch_install.event_helper install)
              ^ " claude")
              timeout;
          ] ))
      (Launch_install.claude_state_events install)
  in
  List.fold_left
    (fun hooks { Launch_install.event; argv } ->
      let group = command_hook (Launch_shlex.join argv) timeout in
      match List.assoc_opt event hooks with
      | Some groups ->
          List.map
            (fun (e, g) ->
              if e = event then (e, groups @ [ group ]) else (e, g))
            hooks
      | None -> hooks @ [ (event, [ group ]) ])
    state
    (Launch_install.project_hooks install Launch_agent.Agent.Claude)

let max_settings_bytes = 1024 * 1024

let settings_object (module F : Launch_fs.S) value =
  let text = Launch_text.lstrip value in
  let raw =
    if
      String.starts_with ~prefix:"{" text || String.starts_with ~prefix:"[" text
    then Some value
    else
      match F.read_bounded value ~max_bytes:max_settings_bytes with
      | Launch_fs.Text t -> Some t
      | Too_large | Unreadable -> None
      | Home_unknown -> raise Home
  in
  match Option.bind raw decode_or_refuse with
  | Some (J.Object fields) -> Some fields
  | _ -> None

let member k fields = List.assoc_opt k fields

let set k v fields =
  if List.mem_assoc k fields then
    List.map (fun (k', v') -> if k' = k then (k, v) else (k', v')) fields
  else fields @ [ (k, v) ]

let command_words hook =
  match hook with
  | J.Object h when member "type" h = Some (J.String "command") -> (
      match member "command" h with
      | Some (J.String c) -> (
          match Launch_shlex.split c with
          | Ok words -> Some words
          | Error _ -> None)
      | _ -> Some [])
  | _ -> Some []

let event_helper hook =
  match command_words hook with
  | Some [ helper; "claude" ] when Launch_text.is_abs helper -> Some helper
  | _ -> None

let is_other_event_helper executable =
  match List.rev (Launch_text.path_parts executable) with
  | name :: parent :: _ ->
      parent = "bin"
      && String.ends_with ~suffix:"-event" name
      && name <> "-event"
  | _ -> false

let is_project_hook hook =
  match command_words hook with
  | Some [ reader; "context"; "--format"; "claude" ] ->
      Launch_text.is_abs reader && Launch_text.basename reader = "work-read"
  | _ -> false

let group_hooks group =
  match group with
  | J.Object g -> (
      match member "hooks" g with Some (J.List l) -> Some l | _ -> None)
  | _ -> None

let helpers_of = function
  | Some (J.List groups) ->
      List.concat_map
        (fun g ->
          match group_hooks g with
          | Some l -> List.filter_map event_helper l
          | None -> [])
        groups
  | _ -> []

let installed_helpers install hooks =
  let others =
    List.map
      (fun event ->
        List.filter is_other_event_helper (helpers_of (member event hooks)))
      (Launch_install.claude_state_events install)
  in
  let common =
    match others with
    | [] -> []
    | first :: rest ->
        List.filter (fun h -> List.for_all (List.mem h) rest) first
  in
  Launch_install.event_helper install :: common

let without_event_hooks groups helpers =
  List.filter_map
    (fun group ->
      match (group, group_hooks group) with
      | J.Object g, Some inner ->
          let remaining =
            List.filter
              (fun hook ->
                (match event_helper hook with
                  | Some h -> not (List.mem h helpers)
                  | None -> true)
                && not (is_project_hook hook))
              inner
          in
          if List.length remaining = List.length inner then Some group
          else if remaining <> [] then
            Some (J.Object (set "hooks" (J.List remaining) g))
          else None
      | _ -> Some group)
    groups

let merged_settings install fs value =
  let settings =
    match value with None -> Some [] | Some v -> settings_object fs v
  in
  match settings with
  | None -> None
  | Some settings -> (
      let hooks, settings =
        match member "hooks" settings with
        | None | Some J.Null -> (Some [], set "hooks" (J.Object []) settings)
        | Some (J.Object h) -> (Some h, settings)
        | Some _ -> (None, settings)
      in
      match hooks with
      | None -> None
      | Some hooks -> (
          let helpers = installed_helpers install hooks in
          let hooks =
            List.filter_map
              (fun (event, existing) ->
                match existing with
                | J.List groups ->
                    let kept = without_event_hooks groups helpers in
                    if groups <> [] && kept = [] then None
                    else Some (event, J.List kept)
                | other -> Some (event, other))
              hooks
          in
          let merged =
            List.fold_left
              (fun acc (event, additions) ->
                match acc with
                | None -> None
                | Some hooks -> (
                    match member event hooks with
                    | None | Some J.Null ->
                        Some (set event (J.List additions) hooks)
                    | Some (J.List existing) ->
                        Some (set event (J.List (existing @ additions)) hooks)
                    | Some _ -> None))
              (Some hooks) (mesh_hooks install)
          in
          match merged with
          | None -> None
          | Some hooks ->
              let settings = set "hooks" (J.Object hooks) settings in
              let settings =
                if List.mem_assoc "tui" settings then settings
                else settings @ [ ("tui", J.String (Launch_install.claude_tui install)) ]
              in
              Some (J.encode ~ensure_ascii:false J.Compact (J.Object settings)))
      )

let claude_args install fs args =
  let rec find i acc = function
    | "--settings" :: value :: rest -> find (i + 2) ((i, 2, value) :: acc) rest
    | arg :: rest -> (
        match Launch_text.drop_prefix ~prefix:"--settings=" arg with
        | Some value -> find (i + 1) ((i, 1, value) :: acc) rest
        | None -> find (i + 1) acc rest)
    | [] -> List.rev acc
  in
  let settings json = [ A.flag Settings; A.value (Settings_json json) ] in
  try
    match find 0 [] args with
    | [] -> (
        match merged_settings install fs None with
        | Some json -> Ok (A.saved args @ settings json)
        | None -> Ok (A.saved args))
    | [ (start, width, value) ] -> (
        match merged_settings install fs (Some value) with
        | None -> Ok (A.saved args)
        | Some json ->
            Ok
              (A.saved (List.filteri (fun i _ -> i < start) args)
              @ settings json
              @ A.saved (List.filteri (fun i _ -> i >= start + width) args)))
    | _ -> Ok (A.saved args)
  with
  | Home -> Error Home_unknown
  | Strict e -> Error (Strict_json e)

let claude_inline install =
  match claude_args install (Launch_fs.real ~env:(fun _ -> None)) [] with
  | Ok args -> args
  | Error _ -> assert false

let codex_args args =
  let args =
    Launch_codex_config.without [ Launch_codex_config.raw_output_key ] args
  in
  let inline =
    if List.mem "--no-alt-screen" args then [] else [ A.flag No_alt_screen ]
  in
  List.filter
    (fun a -> A.word a <> "--dangerously-bypass-hook-trust")
    (A.saved args @ inline)
  @ [
      A.flag Config;
      A.value (Config_item "tui.raw_output_mode=false");
    ]

let bare install fs (kind : R.t) sid =
  let c = A.conversation_arg sid in
  match kind with
  | Agy -> Ok [ A.program Agy; A.flag Conversation_flag; c ]
  | Copilot -> Ok [ A.program Copilot; A.resume_equals sid ]
  | Opencode -> Ok [ A.program Opencode; A.flag Session; c ]
  | Gemini -> Ok [ A.program Gemini; A.flag Resume; c ]
  | Vibe -> Ok [ A.program Vibe; A.flag Resume; c ]
  | Claude ->
      let* rest = claude_args install fs [] in
      Ok ([ A.program Claude; A.flag Resume; c ] @ rest)
  | Codex ->
      Ok ([ A.program Codex; A.flag Resume_subcommand; c ] @ codex_args [])

let shell_words text =
  match Launch_shlex.split text with
  | Ok w -> Ok w
  | Error _ -> Error G.Unparsable_shell

let refuse_unread_launcher kind argv =
  let rest = List.tl argv in
  let at = Launch_entry.shell_command_index argv in
  let* words =
    match at with
    | None -> Ok rest
    | Some at ->
        let* split = shell_words (List.nth argv at) in
        Ok (split @ List.filteri (fun i _ -> i > at) argv)
  in
  let* extra =
    List.fold_left
      (fun acc (i, word) ->
        let* acc = acc in
        if Some i <> at && Launch_text.has_two_words word then
          let* w = shell_words word in
          Ok (acc @ w)
        else Ok acc)
      (Ok [])
      (List.mapi (fun i w -> (i + 1, w)) rest)
  in
  G.refuse_weaker kind (words @ extra) Launcher

let copilot_plugin = "copilot-mesh-plugin"

let is_mesh_copilot_plugin (module F : Launch_fs.S) directory =
  let rec rstrip s =
    if String.ends_with ~suffix:"/" s then
      rstrip (String.sub s 0 (String.length s - 1))
    else s
  in
  Launch_text.basename (rstrip directory) = copilot_plugin
  &&
  let path =
    (if String.ends_with ~suffix:"/" directory then directory
     else directory ^ "/")
    ^ "hooks/hooks.json"
  in
  match F.read_prefix path ~max_bytes:65536 with
  | Some text ->
      let needle = "MESH_EVENT_BIN" in
      let n = String.length text and k = String.length needle in
      let rec go i =
        i + k <= n && (String.sub text i k = needle || go (i + 1))
      in
      go 0
  | None -> false

let is_copilot_board_config value =
  match decode_or_refuse value with
  | Some (J.Object [ ("mcpServers", J.Object (_ :: _ as servers)) ]) ->
      List.for_all
        (fun (name, _) -> List.mem name [ "mesh-board"; "mesh-work"; "mesh-notes" ])
        servers
  | _ -> false

let without_copilot_mesh fs argv =
  let rec go acc = function
    | [] -> List.rev acc
    | word :: rest ->
        let name, equals, attached = Launch_text.partition word '=' in
        let value =
          if equals then Some attached
          else match rest with v :: _ -> Some v | [] -> None
        in
        let own =
          match value with
          | Some v ->
              (name = "--plugin-dir" && is_mesh_copilot_plugin fs v)
              || (name = "--additional-mcp-config" && is_copilot_board_config v)
          | None -> false
        in
        if own then go acc (if equals then rest else List.tl rest)
        else go (word :: acc) rest
  in
  try Ok (go [] argv) with Strict e -> Error (Strict_json e)

let copilot_one_shot word =
  List.mem (Launch_text.before_equals word) [ "-p"; "--prompt"; "--acp" ]
  || String.starts_with ~prefix:"-p" word
     && not (String.starts_with ~prefix:"--" word)

let copilot_resume fs args sid =
  let* args = without_copilot_mesh fs args in
  refused
    (if
       List.exists
         (fun w -> String.starts_with ~prefix:"-" w && copilot_one_shot w)
         args
     then Error (G.One_shot Copilot_print)
     else
       let* kept =
         match G.kept_options Copilot ~strict:false args with
         | Ok (Kept k) -> Ok k
         | Ok Subcommand_seen ->
             let* () = G.refuse_weaker Copilot args Subcommand in
             Ok []
         | Error e -> Error e
       in
       Ok ([ A.program Copilot; A.resume_equals sid ] @ A.saved kept))

let vibe_hooks_dirname = "mesh-vibe-hooks"

let without_mesh_hooks kept =
  let rec rstrip s =
    if String.ends_with ~suffix:"/" s then
      rstrip (String.sub s 0 (String.length s - 1))
    else s
  in
  let rec go acc = function
    | [] -> List.rev acc
    | word :: rest ->
        let value =
          match (word, rest) with
          | "--add-dir", v :: _ -> v
          | _ ->
              let _, _, after = Launch_text.partition word '=' in
              after
        in
        let parts =
          match List.rev (Launch_text.path_parts (rstrip value)) with
          | a :: b :: _ -> [ a; b ]
          | l -> l
        in
        if
          String.starts_with ~prefix:"--add-dir" word
          && List.mem vibe_hooks_dirname parts
        then
          go acc
            (if word = "--add-dir" then match rest with _ :: r -> r | [] -> []
             else rest)
        else go (word :: acc) rest
  in
  go [] kept

let resume_argv ?(strict = false) install fs (kind : R.t) argv sid =
  let c = A.conversation_arg sid in
  match Launch_entry.entry_args kind argv with
  | None when strict -> Error (Refused (G.Strict G.Unknown_launcher))
  | None ->
      let* () =
        refused
          (match argv with
          | [] -> Ok ()
          | _ -> refuse_unread_launcher kind argv)
      in
      bare install fs kind sid
  | Some args -> (
      match kind with
      | Copilot -> copilot_resume fs args sid
      | _ -> (
          let* kept = refused (G.kept_options ~restart:strict kind ~strict args) in
          match kept with
          | Subcommand_seen ->
              let* () = refused (G.refuse_weaker kind args Subcommand) in
              bare install fs kind sid
          | Kept kept -> (
              match kind with
              | Claude ->
                  let* rest = claude_args install fs kept in
                  Ok ([ A.program Claude; A.flag Resume; c ] @ rest)
              | Opencode ->
                  Ok ([ A.program Opencode; A.flag Session; c ] @ A.saved kept)
              | Gemini ->
                  Ok ([ A.program Gemini; A.flag Resume; c ] @ A.saved kept)
              | Agy ->
                  Ok
                    ([ A.program Agy; A.flag Conversation_flag; c ]
                    @ A.saved kept)
              | Vibe ->
                  Ok
                    ([ A.program Vibe; A.flag Resume; c ]
                    @ A.saved (without_mesh_hooks kept))
              | Codex ->
                  Ok
                    ([ A.program Codex; A.flag Resume_subcommand; c ]
                    @ codex_args kept)
              | Copilot -> copilot_resume fs args sid)))

(* OpenCode 2 *)
type opencode2_error =
  | Not_opencode
  | Model_on_fresh
  | Unknown_option of string

let opencode2_message = function
  | Not_opencode -> "not an opencode command"
  | Model_on_fresh -> "OpenCode 2 cannot use a model option on a new session"
  | Unknown_option name ->
      Printf.sprintf
        "OpenCode 2 does not take the option %s: launch refused rather than \
         started without it"
        name

let opencode2_flags =
  [
    "--standalone";
    "--auto";
    "--continue";
    "-c";
    "--print-logs";
    "--help";
    "-h";
    "--version";
    "-v";
  ]

let opencode2_values = [ "--session"; "-s"; "--prompt"; "--log-level" ]
let opencode2_dropped_flags = [ "--mini"; "--no-replay" ]
let opencode2_dropped_values = [ "--model"; "-m"; "--replay-limit" ]

let opencode2_command ~fresh words =
  match words with
  | first :: rest when Launch_text.basename first = "opencode" ->
      let rec go acc = function
        | [] ->
            Ok
              (A.saved [ first ] @ (A.flag Standalone :: A.saved (List.rev acc)))
        | word :: rest ->
            let name = Launch_text.before_equals word
            and has_value = String.contains word '=' in
            if (not (String.starts_with ~prefix:"-" word)) || word = "-" then
              go (word :: acc) rest
            else if name = "--standalone" then go acc rest
            else if List.mem name opencode2_flags && not has_value then
              go (word :: acc) rest
            else if List.mem name opencode2_values then
              match rest with
              | v :: rest' when not has_value -> go (v :: word :: acc) rest'
              | _ -> go (word :: acc) rest
            else if
              List.mem name opencode2_dropped_flags
              || List.mem name opencode2_dropped_values
            then
              if fresh && (name = "--model" || name = "-m") then
                Error Model_on_fresh
              else if List.mem name opencode2_dropped_values && not has_value
              then go acc (match rest with _ :: r -> r | [] -> [])
              else go acc rest
            else Error (Unknown_option name)
      in
      go [] rest
  | _ -> Error Not_opencode

let resumed_codex_id = Mesh_agent_codex_argv.resumed_id

(* Profiles and snapshots *)
type profile_error =
  | Closed_profile
  | Canonical_id
  | Bounded_arguments
  | Ambiguous_entry
  | Profile_refused of error
  | Bounded_profile
  | Not_admitted

let profile_message = function
  | Closed_profile -> "closed resume profile"
  | Canonical_id -> "canonical conversation ID"
  | Bounded_arguments -> "bounded saved arguments"
  | Ambiguous_entry -> "ambiguous saved entry point"
  | Profile_refused e -> message e
  | Bounded_profile -> "bounded resume profile"
  | Not_admitted -> "resume profile not admitted"

let nil = "00000000-0000-0000-0000-000000000000"

let build_resume_profile install fs ~kind ~saved_argv ~conversation_id =
  let kind =
    match kind with
    | J.String "claude" -> Some R.Claude
    | J.String "codex" -> Some R.Codex
    | _ -> None
  in
  match (kind, conversation_id) with
  | Some kind, J.String sid -> (
      if (not (Mesh_agent_codex_argv.thread_id sid)) || sid = nil then
        Error Canonical_id
      else
        let words =
          match saved_argv with
          | J.List l when List.length l <= 256 ->
              List.fold_right
                (fun w acc ->
                  match (w, acc) with
                  | J.String s, Some acc
                    when (not (String.contains s '\000'))
                         && String.length s <= 16384 ->
                      Some (s :: acc)
                  | _ -> None)
                l (Some [])
          | _ -> None
        in
        match words with
        | None -> Error Bounded_arguments
        | Some saved -> (
            match Launch_entry.entry_args kind saved with
            | None -> Error Ambiguous_entry
            | Some args -> (
                match G.kept_options kind ~strict:true args with
                | Error e -> Error (Profile_refused (Refused e))
                | Ok _ -> (
                    match
                      resume_argv install fs kind saved
                        (Option.get (V.conversation sid))
                    with
                    | Error e -> Error (Profile_refused e)
                    | Ok argv -> (
                        let arguments = List.tl (A.render argv) in
                        let profile =
                          [
                            ("version", J.Int 1);
                            ("kind", J.String (R.to_string kind));
                            ("conversationId", J.String sid);
                            ( "arguments",
                              J.List (List.map (fun a -> J.String a) arguments)
                            );
                          ]
                        in
                        let encoded =
                          J.encode ~sort_keys:true ~ensure_ascii:false J.Compact
                            (J.Object profile)
                        in
                        if
                          List.length arguments > 256
                          || String.length encoded > 1048576
                        then Error Bounded_profile
                        else
                          let fingerprint =
                            Digestif.SHA256.(to_hex (digest_string encoded))
                          in
                          let json =
                            J.Object
                              (profile
                              @ [ ("fingerprint", J.String fingerprint) ])
                          in
                          let yojson =
                            `Assoc
                              [
                                ("version", `Int 1);
                                ("kind", `String (R.to_string kind));
                                ("conversationId", `String sid);
                                ( "arguments",
                                  `List
                                    (List.map (fun a -> `String a) arguments) );
                                ("fingerprint", `String fingerprint);
                              ]
                          in
                          match Mesh_resume_profile.of_json yojson with
                          | Ok admitted -> Ok (admitted, json)
                          | Error Mesh_resume_profile.Invalid ->
                              Error Not_admitted)))))
  | _ -> Error Closed_profile

type snapshot_error =
  | Closed_snapshot
  | Closed_descriptor
  | Bounded_source
  | Unconfigured_agent
  | Bounded_snapshot
  | Profile of profile_error

let snapshot_message = function
  | Closed_snapshot -> "closed startup snapshot"
  | Closed_descriptor -> "closed saved descriptor"
  | Bounded_source -> "bounded local source"
  | Unconfigured_agent -> "unconfigured agent"
  | Bounded_snapshot -> "bounded startup snapshot"
  | Profile e -> profile_message e

let receipt_ok r =
  String.length r = 81
  && r.[64] = ':'
  && String.for_all
       (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false)
       (String.sub r 0 64)
  && (match r.[65] with '0' .. '7' -> true | _ -> false)
  && String.for_all
       (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false)
       (String.sub r 66 15)
  && String.sub r 65 16 <> String.make 16 '0'

let build_resume_snapshot install fs ~launchers ~descriptors =
  match (launchers, descriptors) with
  | J.Object l, J.List ds
    when List.for_all (fun (k, _) -> k = "claude" || k = "codex") l
         && List.length ds <= 200 -> (
      let rec go receipts acc = function
        | [] -> Ok (List.rev acc)
        | d :: rest -> (
            let keys =
              [
                "conversationId";
                "cwd";
                "kind";
                "receipt";
                "savedArgv";
                "source";
              ]
            in
            match d with
            | J.Object fields
              when List.sort compare (List.map fst fields) = keys -> (
                let get k = List.assoc k fields in
                match (get "source", get "receipt", get "cwd") with
                | J.String source, J.String receipt, J.String cwd
                  when String.length source <= 2048
                       && (not (String.contains source '\000'))
                       && receipt_ok receipt
                       && (not (List.mem receipt receipts))
                       && String.starts_with ~prefix:"/" cwd
                       && String.length cwd <= 4096
                       && not (String.contains cwd '\000') -> (
                    match
                      build_resume_profile install fs ~kind:(get "kind")
                        ~saved_argv:(get "savedArgv")
                        ~conversation_id:(get "conversationId")
                    with
                    | Error e -> Error (Profile e)
                    | Ok (_, profile) ->
                        let kind =
                          match get "kind" with J.String k -> k | _ -> ""
                        in
                        if not (List.mem_assoc kind l) then
                          Error Unconfigured_agent
                        else
                          go (receipt :: receipts)
                            (J.Object
                               [
                                 ("source", J.String source);
                                 ("receipt", J.String receipt);
                                 ("cwd", J.String cwd);
                                 ("profile", profile);
                               ]
                            :: acc)
                            rest)
                | _ -> Error Bounded_source)
            | _ -> Error Closed_descriptor)
      in
      match go [] [] ds with
      | Error e -> Error e
      | Ok entries ->
          let snapshot =
            J.Object
              [
                ("version", J.Int 1);
                ("launchers", launchers);
                ("presets", J.List entries);
              ]
          in
          if
            String.length (J.encode ~ensure_ascii:false J.Compact snapshot)
            > 4194304
          then Error Bounded_snapshot
          else Ok snapshot)
  | _ -> Error Closed_snapshot
