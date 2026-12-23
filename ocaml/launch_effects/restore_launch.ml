(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t
type environ = (string * string) list

let member k = function
  | `Assoc f -> ( match List.assoc_opt k f with Some v -> v | None -> `Null)
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _ -> `Null

(* Python's truth value of a JSON value *)
let truthy = function
  | `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false
  | `Float f -> f <> 0.
  | `Intlit _ | `Bool true | `Int _ | `String _ | `List _ | `Assoc _ -> true

let str_opt = function `String s -> Some s | _ -> None
let getenv environ k = List.assoc_opt k environ

(* ------------------------------------------------------------------ files *)

let is_dir p = try Sys.is_directory p with Sys_error _ -> false

(* os.path.isfile: the link followed *)
let is_file p =
  match Unix.stat p with
  | { Unix.st_kind = Unix.S_REG; _ } -> true
  | { Unix.st_kind = Unix.S_DIR | S_CHR | S_BLK | S_LNK | S_FIFO | S_SOCK; _ } -> false
  | exception Unix.Unix_error _ -> false

(* the names glob's [*] lists: none starting with a dot; an unreadable folder lists none *)
let listed dir =
  match Sys.readdir dir with
  | names -> List.filter (fun n -> n <> "" && n.[0] <> '.') (Array.to_list names)
  | exception Sys_error _ -> []

(* the head glob keeps of a literal folder: os.path.split strips its trailing slashes *)
let glob_dir dir =
  let n = String.length dir in
  let rec last i = if i > 0 && dir.[i - 1] = '/' then last (i - 1) else i in
  match last n with 0 when n > 0 -> String.make 1 '/' | i -> String.sub dir 0 i

let child dir name = if dir = "/" then "/" ^ name else dir ^ "/" ^ name

(* the folders glob finds under dir for [levels] star components *)
let rec folders dir levels =
  if levels = 0 then [ dir ]
  else
    List.concat_map
      (fun name ->
        let path = child dir name in
        if is_dir path then folders path (levels - 1) else [])
      (listed dir)

(* ------------------------------------------------- conversations on disk *)

type transcript = Literal of string | Rollout of string

type layout = { variable : string; default : string; data : string; levels : int; transcript : transcript }

(* _conversation_layout *)
let layout kind sid =
  match kind with
  | "claude" ->
      Some { variable = "CLAUDE_CONFIG_DIR"; default = ".claude"; data = "projects"; levels = 1; transcript = Literal (sid ^ ".jsonl") }
  | "codex" ->
      Some { variable = "CODEX_HOME"; default = ".codex"; data = "sessions"; levels = 3; transcript = Rollout sid }
  | _ -> None

(* fnmatch("rollout-*-<sid>.jsonl") *)
let rollout_of sid name =
  let prefix = "rollout-" and suffix = "-" ^ sid ^ ".jsonl" in
  String.starts_with ~prefix name
  && String.ends_with ~suffix name
  && String.length name >= String.length prefix + String.length suffix

(* whether glob finds a transcript file of the layout under folder *)
let transcript_in folder l =
  List.exists
    (fun dir ->
      match l.transcript with
      | Literal name -> is_file (child dir name)
      | Rollout sid -> List.exists (fun n -> rollout_of sid n && is_file (child dir n)) (listed dir))
    (folders (glob_dir folder) l.levels)

(* _conversation_found_in_root *)
let found_in_root root l =
  match root with
  | Some root when root <> "" ->
      let folder = Mesh_pycompat.join root l.data in
      is_dir folder && transcript_in folder l
  | Some _ | None -> false

let conversation_found_in_root ~root ~kind ~sid =
  match layout kind sid with Some l -> found_in_root root l | None -> false

(* _conversation_missing *)
let conversation_missing ~environ ~home ~account_folder ~kind ~sid ~account ~bound_default_root =
  match layout kind sid with
  | None -> false
  | Some l -> (
      match (bound_default_root, account) with
      | Some root, None -> not (found_in_root (Some root) l)
      | _ ->
          let folders =
            match account with
            | Some account -> (
                match account_folder ~account ~kind with
                | Some folder when folder <> "" -> [ Mesh_pycompat.join folder l.data ]
                | Some _ | None -> [])
            | None ->
                let configured = Option.value (getenv environ l.variable) ~default:"" in
                let roots = if Mesh_pycompat.is_absolute configured then [ configured ] else [] in
                List.map (fun r -> Mesh_pycompat.join r l.data) (roots @ [ Mesh_pycompat.join home l.default ])
          in
          let present = List.filter is_dir folders in
          present <> [] && not (List.exists (fun f -> transcript_in f l) present))

(* --------------------------------------------------------- Pi transcripts *)

(* [0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12} *)
let pi_sid sid =
  let hex c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') in
  String.length sid = 36
  && List.for_all
       (fun i -> match i with 8 | 13 | 18 | 23 -> sid.[i] = '-' | _ -> hex sid.[i])
       (List.init 36 Fun.id)

let first_line path =
  match open_in_bin path with
  | exception Sys_error _ -> None
  | ic ->
      Fun.protect ~finally:(fun () -> close_in_noerr ic) @@ fun () ->
      (match input_line ic with line -> Some line | exception End_of_file -> Some "" | exception Sys_error _ -> None)

(* discover._pi_header(path)["id"]: a v3 session header *)
let pi_header_id path =
  match Option.map (Mesh_jsonl_value.decode Mesh_jsonl_value.default_limits) (first_line path) with
  | Some (Ok (`Assoc _ as h)) -> (
      let v3 = match member "version" h with `Int 3 -> true | `Float f -> f = 3. | _ -> false in
      match (member "type" h, member "cwd" h, member "id" h) with
      | `String "session", `String _, `String id when v3 -> Some id
      | _ -> None)
  | Some (Ok _ | Error _) | None -> None

let parts p = List.filter (fun s -> s <> "") (String.split_on_char '/' p)

(* os.path.commonpath((root, path)) == root, both absolute *)
let under ~root path =
  let rec prefix a b = match (a, b) with [], _ -> true | x :: a, y :: b -> x = y && prefix a b | _ :: _, [] -> false in
  prefix (parts root) (parts path)

let realpath p = try Some (Mesh_pycompat.realpath p) with Invalid_argument _ -> None

(* discover._pi_sessions(session_dir) *)
let pi_sessions ~environ ~home session_dir =
  let jsonl n = String.length n > 6 && String.ends_with ~suffix:".jsonl" n in
  match session_dir with
  | Some dir -> (
      let dir = glob_dir dir in
      match realpath dir with
      | None -> []
      | Some root ->
          List.filter_map
            (fun n ->
              let p = child dir n in
              if jsonl n && match realpath p with Some r -> under ~root r | None -> false then Some p else None)
            (listed dir))
  | None ->
      let base =
        match getenv environ "PI_CODING_AGENT_DIR" with Some b when b <> "" -> b | Some _ | None -> home ^ "/.pi/agent"
      in
      let base = Mesh_pycompat.expanduser ~environ:(getenv environ) base in
      List.concat_map
        (fun dir -> List.filter_map (fun n -> if jsonl n then Some (child dir n) else None) (listed dir))
        (folders (child (glob_dir base) "sessions") 1)

let pi_session_path ~environ ~home sid session_dir =
  let valid_dir = match session_dir with Some d -> Mesh_pycompat.is_absolute d | None -> true in
  if not (pi_sid sid && valid_dir) then None
  else
    match List.filter (fun p -> pi_header_id p = Some sid) (pi_sessions ~environ ~home session_dir) with
    | [ path ] -> Some path
    | _ -> None

(* server._selected_pi_transcript(path, session_dir) *)
let selected_pi_transcript ~environ ~home path session_dir =
  Mesh_pycompat.is_absolute path
  &&
  match (realpath session_dir, realpath path) with
  | Some directory, Some candidate when under ~root:directory candidate -> (
      match pi_header_id candidate with
      | None -> false
      | Some id -> (
          match pi_session_path ~environ ~home id (Some session_dir) with
          | Some selected -> realpath selected = Some candidate
          | None -> false))
  | _ -> false

(* --------------------------------------------------------- _resume_argv *)

let resume_argv ?(strict = false) ~install ~fs ~environ ~home (agent : json) (context : json option) =
  let sid = member "session_id" agent in
  match sid with
  | `String sid when sid <> "" && member "identity_source" agent <> `String "history_cwd" -> (
      let kind = match member "type" agent with `String k -> k | _ -> "" in
      match Mesh_agentcap.agent_of_string kind with
      | None -> Error (bad_request (Printf.sprintf "unknown Mesh agent: '%s'" kind))
      | Some a -> (
          match Mesh_agentcap.require_supported a Mesh_agentcap.Resume with
          | Error u ->
              Error
                (bad_request
                   (Printf.sprintf "%s %s: %s" (Mesh_agentcap.agent_name u.agent)
                      (Mesh_agentcap.feature_name u.feature) (Mesh_agentcap.status_name u.status)))
          | Ok () -> (
              let injected agent_kind argv =
                match Launch_inject.inject install agent_kind argv with
                | Ok argv -> Ok argv
                | Error Launch_inject.Pi_mcp_disabled -> Error (Crash ("ValueError: " ^ Launch_inject.message Pi_mcp_disabled))
                | Error (Launch_inject.Unreadable_board_config as e) ->
                    Error (Crash ("refused: " ^ Launch_inject.message e))
              in
              match Launch_agent.Resumable.of_string kind with
              | None -> (
                  (* pi: the one transcript of the conversation, in the profile's history folder when bound *)
                  let history = Option.map (fun c -> member "history" (member "roots" c)) context in
                  let path =
                    match history with
                    | Some (`String h) -> pi_session_path ~environ ~home sid (Some h)
                    | Some _ -> None
                    | None -> pi_session_path ~environ ~home sid None
                  in
                  match path with
                  | None -> Error (conflict "Pi conversation missing or ambiguous; resume refused")
                  | Some path -> injected Launch_agent.Agent.Pi [ "pi"; "--session"; path ])
              | Some r -> (
                  let argv =
                    match member "argv" agent with
                    | `List words -> List.map (fun w -> match w with `String w -> Some w | _ -> None) words
                    | _ -> []
                  in
                  if List.mem None argv then Error (Crash "AttributeError: a saved argv word that is not a str")
                  else
                  let argv = List.filter_map Fun.id argv in
                  match Launch_argv.conversation sid with
                  | None -> Error (Crash "ValueError: a conversation id with NUL")
                  | Some conv -> (
                      match Launch_resume.resume_argv ~strict install fs r argv conv with
                      | Ok args -> injected (Launch_agent.Resumable.to_agent r) (Launch_resume.Arg.render args)
                      | Error (Launch_resume.Refused _ as e) -> Error (conflict (Launch_resume.message e))
                      | Error (Launch_resume.Home_unknown as e) -> Error (Crash ("RuntimeError: " ^ Launch_resume.message e))
                      | Error (Launch_resume.Strict_json _ as e) -> Error (Crash ("refused: " ^ Launch_resume.message e))))
              )))
  | _ -> Error (bad_request "Session ID not found")

(* ------------------------------------------------------ the restore offer *)

(* entry["agent"] when truthy: an empty agent is no agent, as Python reads it *)
let entry_agent entry = match member "agent" entry with `Assoc (_ :: _) as a -> Some a | _ -> None

(* _unavailable_pi_profile_offer *)
let unavailable_pi_profile_offer entry =
  truthy (member "account" entry)
  && (match entry_agent entry with Some a -> member "type" a = `String "pi" | None -> false)
  && not (G7b_ids.accounts_digest (member "account_context_revision" entry))

let default_root ~environ kind =
  match Account_context.default_context kind environ with Ok c -> Some c.root | Error _ -> None

(* _default_root_listable: the default account's folder can be entered and listed, its data folder and every
   folder the transcript pattern goes through can be listed (os.scandir, hidden entries included), and every
   entry of those folders can be inspected (a link whose target cannot be reached may be the transcript); any
   error, or a default account that cannot be identified, proves nothing. A dangling link is no transcript. *)
exception Unlistable

let root_listable ~root ~kind ~allow_missing_data =
  let enter folder =
    match Unix.stat (Filename.concat folder Filename.current_dir_name) with
    | _ -> ()
    | exception Unix.Unix_error _ -> raise Unlistable
  in
  (* DirEntry.is_dir: the link followed; a missing target is false, any other error raises *)
  let dir_entry p =
    match Unix.stat p with
    | { Unix.st_kind = Unix.S_DIR; _ } -> true
    | { Unix.st_kind = Unix.S_REG | S_CHR | S_BLK | S_LNK | S_FIFO | S_SOCK; _ } -> false
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> false
    | exception Unix.Unix_error _ -> raise Unlistable
  in
  let rec walk folder depth =
    enter folder;
    let names = match Sys.readdir folder with names -> Array.to_list names | exception Sys_error _ -> raise Unlistable in
    (* every entry inspected, the leaf folder's too *)
    let children = List.filter dir_entry (List.map (Filename.concat folder) names) in
    let children = if depth > 0 then children else [] in
    List.iter (fun c -> walk c (depth - 1)) children
  in
  match (root, layout kind "") with
  | Some root, Some l -> (
      match
        enter root;
        (match Sys.readdir root with _ -> () | exception Sys_error _ -> raise Unlistable);
        let data = Mesh_pycompat.join root l.data in
        (if allow_missing_data then
           match Unix.lstat data with
           | _ -> walk data l.levels
           | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ()
           | exception Unix.Unix_error _ -> raise Unlistable
         else walk data l.levels)
      with
      | () -> true
      | exception Unlistable -> false)
  | None, _ | _, None -> false

let default_root_listable ~environ ~kind =
  root_listable ~root:(default_root ~environ kind) ~kind ~allow_missing_data:false

(* _restore_identity after respawn.restore_identity: the conversation looked for on disk *)
let restore_identity_on_disk ~environ ~home ~account_folder (entry, reason) =
  match entry_agent entry with
  | None -> (entry, reason)
  | Some agent -> (
      let kind = match member "type" agent with `String k -> k | _ -> "" in
      (* account is not None: an alias that is not a str names no folder, never the default account's *)
      let account = match member "account" entry with `Null -> None | `String a -> Some a | _ -> Some "" in
      let bound_default = (not (truthy (member "account" entry))) && member "default_context_revision" entry <> `Null in
      let bound_root = if bound_default then `Root (default_root ~environ kind) else `None in
      match bound_root with
      | `Root None -> (entry, reason)
      | (`Root (Some _) | `None) as bound_root ->
          let bound_default_root = match bound_root with `Root r -> r | `None -> None in
          let bound_named = truthy (member "account" entry) && truthy (member "account_context_revision" entry) in
          let missing =
            match member "session_id" agent with
            | `String sid when sid <> "" && not bound_named && not (kind = "claude" && bound_default) ->
                conversation_missing ~environ ~home ~account_folder ~kind ~sid ~account ~bound_default_root
            | _ -> false
          in
          if missing then
            let agent = match agent with `Assoc f -> `Assoc (List.map (fun (k, v) -> if k = "session_id" then (k, `Null) else (k, v)) f) | a -> a in
            let entry = match entry with `Assoc f -> `Assoc (List.map (fun (k, v) -> if k = "agent" then (k, agent) else (k, v)) f) | e -> e in
            (entry, Some "not found")
          else (entry, reason))

let ( let* ) = Result.bind

(* _restore_launch_context *)
let restore_launch_context ~native ~environ ~profile entry =
  let account = member "account" entry in
  let agent = entry_agent entry in
  let* () =
    match agent with
    | Some a when (not (truthy account)) && member "default_context_revision" entry <> `Null -> (
        match member "default_context_revision" entry with
        | `String revision ->
            Launch_effects.validate_default_restore ~environ ~known_agent:(str_opt (member "type" a)) ~revision
        | _ -> Error (conflict "Default account context changed; resume refused"))
    | Some _ | None -> Ok ()
  in
  match agent with
  | Some a when truthy account ->
      if not native then
        if truthy (member "account_context_revision" entry) then
          Error (conflict "Account profile context changed; resume refused")
        else Ok None
      else (
        match member "account_context_revision" entry with
        | `String revision when G7b_ids.accounts_digest (`String revision) -> (
            match account with
            | `String account -> profile ~account ~agent:(match member "type" a with `String t -> t | _ -> "") ~revision
            | _ ->
                (* deviation: Python hands an alias that is not a str to the accounts helper; refused here *)
                Error (conflict "Account profile context unknown; resume refused"))
        | _ -> Error (conflict "Account profile context unknown; resume refused"))
  | _ -> Ok None

let unavailable_conversation = conflict "Bound account conversation unavailable; restore refused"

(* _verified_restore_context *)
let verified_restore_context ?(empty = false) ~native ~environ ~home ~profile entry =
  let* context = restore_launch_context ~native ~environ ~profile entry in
  match entry_agent entry with
  | None -> Ok context
  | Some agent -> (
      match member "session_id" agent with
      | `String sid when sid <> "" -> (
          let kind = match member "type" agent with `String k -> k | _ -> "" in
          let account = truthy (member "account" entry) in
          let roots key = match context with Some c -> str_opt (member key (member "roots" c)) | None -> None in
          if kind = "pi" && account then
            match roots "history" with
            | Some h when h <> "" && pi_session_path ~environ ~home sid (Some h) <> None -> Ok context
            | Some _ | None -> Error unavailable_conversation
          else
            match layout kind sid with
            | None -> Ok context
            | Some l ->
                let root =
                  if account && truthy (member "account_context_revision" entry) then Some (roots "config")
                  else if (not account) && truthy (member "default_context_revision" entry) then
                    Some (default_root ~environ kind)
                  else None
                in
                match root with
                | None -> if empty then Error unavailable_conversation else Ok context
                | Some root ->
                    let found = found_in_root root l in
                    if empty then
                      if kind = "claude" && not found && root_listable ~root ~kind ~allow_missing_data:true then Ok context
                      else Error (conflict "Empty resume refused; the history or account context changed")
                    else if found then Ok context else Error unavailable_conversation)
      | _ -> Ok context)
