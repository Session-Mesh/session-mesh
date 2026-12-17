(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_history_state
module Py = Mesh_history_py
open Py

let line_limits : Mesh_jsonl_value.limits =
  {
    max_bytes = 64 * 1024 * 1024;
    max_depth = 1000;
    invalid_utf8 = Mesh_jsonl_value.Reject;
  }

let ts v = match v with `String s -> fromisoformat_timestamp s | _ -> None
let truthy_ts = function Some f when f <> 0. -> Some f | _ -> None
let opt_truthy = function Some f when f <> 0. -> true | _ -> false

let stamp s t =
  match truthy_ts t with
  | None -> ()
  | Some ts ->
      if not (opt_truthy s.started) then s.started <- Some ts;
      s.updated <- Some ts

let set_if_empty cur v = if cur = "" then v else cur

(* history._text *)
let text content =
  match content with
  | `String s -> strip s
  | `List l ->
      let parts =
        List.filter_map
          (fun (b : Yojson.Safe.t) ->
            match b with
            | `String s -> Some s
            | `Assoc _ as b -> (
                match get b "type" with
                | `String ("text" | "input_text") -> (
                    match get_or b "text" (`String "") with
                    | `String s -> Some s
                    | _ -> raise Bad_line)
                | _ -> None)
            | _ -> None)
          l
      in
      strip (String.concat " " parts)
  | _ -> ""

(* history._parts *)
let parts content =
  match content with
  | `String s -> strip s
  | `List l ->
      let one : Yojson.Safe.t -> string option = function
        | `String s -> Some s
        | `Assoc _ as p -> Some (py_str (get p "text" ||| `String ""))
        | _ -> None
      in
      strip (String.concat " " (List.filter_map one l))
  | _ -> ""

let id_ok s =
  let n = String.length s in
  let alnum c =
    (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
  in
  n >= 8 && n <= 64
  && alnum s.[0]
  &&
  let ok = ref true in
  String.iteri
    (fun i c ->
      if i > 0 && not (alnum c || c = '_' || c = '-') then ok := false)
    s;
  !ok

let uuid_ok s =
  let hex c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') in
  String.length s = 36
  &&
  let ok = ref true in
  String.iteri
    (fun i c ->
      if i = 8 || i = 13 || i = 18 || i = 23 then (if c <> '-' then ok := false)
      else if not (hex c) then ok := false)
    s;
  !ok

let auto_prefixes =
  [
    "<local-command";
    "<command-";
    "<bash-input>";
    "<bash-stdout>";
    "<bash-stderr>";
    "<system-reminder>";
    "<task-notification>";
    "Base directory for this skill:";
    "Caveat:";
  ]

let recap_leads =
  [
    "This session is being continued from a previous conversation that ran out \
     of context.";
    "The summary below covers the earlier portion of the conversation.";
  ]

let starts_with_any l s = List.exists (fun prefix -> has_prefix ~prefix s) l

let str_or_empty v =
  match v with
  | `String s -> s
  | `Null -> ""
  | v -> if truthy v then raise Bad_line else ""

(* [x or ""] *)
let or_empty v = if truthy v then str_exn v else ""

let note_user s t =
  s.n_user <- s.n_user + 1;
  s.first <- set_if_empty s.first (clip t 240);
  s.last_user <- clip t 400

let prefix_n s n = cp_prefix s n

let tokens_of u =
  let g k = get u k ||| `Int 0 in
  [
    g "input_tokens";
    g "output_tokens";
    g "cache_read_input_tokens";
    g "cache_creation_input_tokens";
  ]

(* [x += n] where n is whatever the transcript held: a number, else TypeError *)
let num (v : Yojson.Safe.t) =
  match v with
  | `Int i -> i
  | `Float f -> int_of_float f
  | `Bool b -> if b then 1 else 0
  | _ -> raise Bad_line

let add_to s i n =
  match i with
  | 0 -> s.tin <- s.tin + n
  | 1 -> s.tout <- s.tout + n
  | 2 -> s.tcr <- s.tcr + n
  | _ -> s.tcw <- s.tcw + n

(* for k, n in zip(keys, use): s[k] += n *)
let add_usage s use = List.iteri (fun i v -> add_to s i (num v)) use

(* for k, old, new in zip(keys, prev, use): s[k] += new - old *)
let replace_usage s old use =
  List.iteri (fun i (o, n) -> add_to s i (num n - num o)) (List.combine old use)

let cap n l =
  let len = List.length l in
  if len <= n then l else List.filteri (fun i _ -> i >= len - n) l

let find_id s mid =
  if truthy mid then List.find_opt (fun (m, _) -> m = mid) s.ids else None

let replace_id s mid use =
  s.ids <- List.map (fun (m, u) -> if m = mid then (m, use) else (m, u)) s.ids

let claude_line s d =
  let t = get d "type" in
  stamp s (ts (get d "timestamp"));
  if truthy (get d "isSidechain") then ()
  else
    match t with
    | `String "user" ->
        let tx = text (get (get_or d "message" (`Assoc [])) "content") in
        if s.cwd = "" && truthy (get d "cwd") then (
          s.cwd <- str_exn (get d "cwd");
          s.branch <- or_empty (get d "gitBranch");
          s.version <- or_empty (get d "version"));
        if truthy (get d "isCompactSummary") then
          let tx =
            List.fold_left
              (fun tx lead ->
                if has_prefix ~prefix:lead tx then
                  lstrip
                    (String.sub tx (String.length lead)
                       (String.length tx - String.length lead))
                else tx)
              tx recap_leads
          in
          s.summary <- prefix_n tx summary_max
        else if
          truthy (get d "isMeta")
          || tx = ""
          || starts_with_any auto_prefixes tx
          || get d "toolUseResult" <> `Null
        then ()
        else (
          note_user s tx;
          if truthy (get d "gitBranch") then
            s.branch <- str_exn (get d "gitBranch"))
    | `String "assistant" -> (
        let m = get d "message" ||| `Assoc [] in
        let mid = get m "id" in
        let tx = text (get m "content") in
        if tx <> "" then s.last_assistant <- clip tx 400;
        let u = get m "usage" ||| `Assoc [] in
        let use = tokens_of u in
        match find_id s mid with
        | Some (_, old) ->
            replace_usage s old use;
            replace_id s mid use
        | None ->
            s.ids <- cap 8 (s.ids @ [ (mid, use) ]);
            s.n_assistant <- s.n_assistant + 1;
            add_usage s use;
            let stu = get u "server_tool_use" ||| `Assoc [] in
            s.web <-
              s.web
              + num_or_zero (get stu "web_search_requests")
              + num_or_zero (get stu "web_fetch_requests");
            let model = get m "model" in
            if truthy model then
              let model = str_exn model in
              if
                (not (has_prefix ~prefix:"<" model))
                && not (List.mem model s.models)
              then s.models <- s.models @ [ model ])
    | `String "system" when get d "subtype" = `String "away_summary" -> (
        match get d "content" with
        | `String c when strip c <> "" ->
            let n = String.concat " " (words c) in
            let suffix = "(disable recaps in /config)" in
            s.recap <-
              (if has_suffix ~suffix n then (
                 let k = String.length n - String.length suffix in
                 let k = ref k in
                 while !k > 0 && n.[!k - 1] = ' ' do
                   decr k
                 done;
                 String.sub n 0 !k)
               else n)
        | _ -> ())
    | `String "ai-title" when truthy (get d "aiTitle") ->
        s.title <- strip (str_exn (get d "aiTitle"))
    | `String "custom-title" when truthy (get d "customTitle") ->
        s.name <- strip (str_exn (get d "customTitle"))
    | `String "summary" when truthy (get d "summary") && s.title = "" ->
        s.title <- strip (str_exn (get d "summary"))
    | _ -> ()

(* ---- codex *)

let codex_message s role text source =
  match (role, text) with
  | `String (("user" | "assistant") as role), `String text when strip text <> ""
    -> (
      let text = strip text in
      let fp = Digestif.SHA256.(to_hex (digest_string text)) in
      let pending = Option.value ~default:[] s.codex_messages in
      s.codex_messages <- Some pending;
      let rec take i = function
        | [] -> None
        | (src, r, f) :: rest ->
            if src <> source && r = role && f = fp then Some i
            else take (i + 1) rest
      in
      match take 0 pending with
      | Some i ->
          s.codex_messages <- Some (List.filteri (fun j _ -> j <> i) pending)
      | None ->
          s.codex_messages <- Some (cap 8 (pending @ [ (source, role, fp) ]));
          if role = "user" then note_user s text
          else (
            s.n_assistant <- s.n_assistant + 1;
            s.last_assistant <- clip text 400))
  | _ -> ()

let codex_text content =
  match content with
  | `List l ->
      String.concat " "
        (List.filter_map
           (fun (b : Yojson.Safe.t) ->
             match b with
             | `Assoc _ -> (
                 match (get b "type", get b "text") with
                 | `String ("input_text" | "output_text" | "text"), `String t ->
                     Some t
                 | _ -> None)
             | _ -> None)
           l)
  | `String s -> s
  | _ -> ""

let codex_line s d =
  let t = get d "type" in
  let p = get d "payload" ||| `Assoc [] in
  stamp s (ts (get d "timestamp"));
  match t with
  | `String "session_meta"
    when s.id = None
         && match get p "id" with `String i -> i <> "" | _ -> false ->
      s.id <- Some (str_exn (get p "id"));
      s.cwd <- or_empty (get p "cwd");
      s.version <- or_empty (get p "cli_version");
      s.branch <- or_empty (get (get p "git" ||| `Assoc []) "branch");
      s.sub <- (match get p "source" with `Assoc _ -> true | _ -> false);
      s.source <- (match get p "source" with `String x -> x | _ -> "")
  | `String "turn_context" ->
      let model = get p "model" in
      (if truthy model then
         let model = str_exn model in
         if not (List.mem model s.models) then s.models <- s.models @ [ model ]);
      s.cwd <-
        (let c = get p "cwd" in
         if truthy c then str_exn c else s.cwd)
  | `String "compacted" when truthy (get p "message") ->
      s.summary <- prefix_n (py_str (get p "message")) summary_max
  | `String "event_msg" -> (
      match get p "type" with
      | `String "user_message" ->
          codex_message s (`String "user") (get p "message") "event"
      | `String "agent_message" ->
          codex_message s (`String "assistant") (get p "message") "event"
      | `String "token_count" when truthy (get p "info") ->
          let u = get (get p "info") "total_token_usage" ||| `Assoc [] in
          let cached = num_or_zero (get u "cached_input_tokens") in
          s.tin <- num_or_zero (get u "input_tokens") - cached;
          s.tcr <- cached;
          s.tout <- num_or_zero (get u "output_tokens")
      | _ -> ())
  | `String "response_item" -> (
      match get p "type" with
      | `String "message" ->
          codex_message s (get p "role")
            (`String (codex_text (get p "content")))
            "response"
      | `String "web_search_call" -> s.web <- s.web + 1
      | _ -> ())
  | _ -> ()

(* ---- pi *)

let append_model s m =
  if not (List.mem m s.models) then s.models <- s.models @ [ m ]

let pi_line s d =
  if get d "type" = `String "session" then (
    if
      (match get d "version" with
        | `Int 3 -> true
        | `Float 3. -> true
        | _ -> false)
      &&
      match (get d "cwd", get d "id") with
      | `String _, `String i -> uuid_ok i
      | _ -> false
    then (
      s.id <- Some (str_exn (get d "id"));
      s.cwd <- str_exn (get d "cwd");
      s.version <- "3";
      s.started <- ts (get d "timestamp")))
  else if s.id = None then ()
  else (
    (match truthy_ts (ts (get d "timestamp")) with
    | Some t -> s.updated <- Some t
    | None -> ());
    if get d "type" = `String "session_info" then
      s.name <- clip (py_str (get d "name" ||| `String "")) 160;
    if get d "type" = `String "message" then
      let m = get d "message" ||| `Assoc [] in
      let tx = text (get m "content") in
      match get m "role" with
      | `String "user" when tx <> "" -> note_user s tx
      | `String "assistant" ->
          s.n_assistant <- s.n_assistant + 1;
          if tx <> "" then s.last_assistant <- clip tx 400;
          let model = get m "model" in
          if truthy model then append_model s (str_exn model)
      | _ -> ())

(* ---- the other agents *)

let say s role tx =
  let tx = match tx with `String x -> strip x | _ -> "" in
  match role with
  | `User when tx <> "" -> note_user s tx
  | `Assistant ->
      s.n_assistant <- s.n_assistant + 1;
      if tx <> "" then s.last_assistant <- clip tx 400
  | `User -> ()

(* history._count: true the first time the message is seen *)
let count s mid use =
  match find_id s mid with
  | Some (_, old) ->
      replace_usage s old use;
      replace_id s mid use;
      false
  | None ->
      s.ids <- cap 64 (s.ids @ [ (mid, use) ]);
      add_usage s use;
      true

let gemini_line s d =
  match get d "$set" with
  | `Assoc _ as update ->
      (match get update "summary" with
      | `String x -> s.title <- clip x 160
      | _ -> ());
      stamp s (ts (get update "lastUpdated"))
  | _ ->
      if has_key d "$rewindTo" then ()
      else if (not (has_key d "messages")) && not (has_key d "type") then (
        if s.id = None then
          match get d "sessionId" with
          | `String i when id_ok i ->
              let cwd =
                match get d "directories" with
                | `List (`String c :: _) -> c
                | _ -> ""
              in
              s.id <- Some i;
              s.started <- ts (get d "startTime");
              s.updated <- ts (get d "lastUpdated");
              s.cwd <- cwd;
              s.sub <- get d "kind" = `String "subagent"
          | _ -> ())
      else (
        stamp s (ts (get d "timestamp"));
        let kind = get d "type" in
        let tokens = get d "tokens" ||| `Assoc [] in
        let cached = int_or_zero (get tokens "cached") in
        let a, b, c, e =
          ( int_or_zero (get tokens "input") - cached,
            int_or_zero (get tokens "output")
            + int_or_zero (get tokens "thoughts"),
            cached,
            0 )
        in
        let use = [ `Int a; `Int b; `Int c; `Int e ] in
        let first =
          count s (get d "id")
            (if kind = `String "gemini" then use
             else [ `Int 0; `Int 0; `Int 0; `Int 0 ])
        in
        if kind = `String "gemini" && truthy (get d "model") then
          append_model s (str_exn (get d "model"));
        if first then
          match kind with
          | `String "user" -> say s `User (`String (parts (get d "content")))
          | `String "gemini" ->
              say s `Assistant (`String (parts (get d "content")))
          | _ -> ())

let copilot_line s d =
  let kind = get d "type" in
  let data = get d "data" ||| `Assoc [] in
  stamp s (ts (get d "timestamp"));
  match kind with
  | `String "session.start"
    when s.id = None
         && match get data "sessionId" with `String i -> id_ok i | _ -> false ->
      let ctx = get data "context" ||| `Assoc [] in
      s.id <- Some (str_exn (get data "sessionId"));
      s.cwd <- (match get ctx "cwd" with `String c -> c | _ -> "");
      s.version <- py_str (get data "copilotVersion" ||| `String "");
      s.started <-
        (match truthy_ts (ts (get data "startTime")) with
        | Some t -> Some t
        | None -> s.started)
  | `String "session.model_change" -> (
      match get data "newModel" with `String m -> append_model s m | _ -> ())
  | `String (("user.message" | "assistant.message") as k) ->
      if count s (get d "id") [ `Int 0; `Int 0; `Int 0; `Int 0 ] then (
        say s
          (if k = "user.message" then `User else `Assistant)
          (get data "content");
        s.tout <- s.tout + int_or_zero (get data "outputTokens"))
  | _ -> ()

let agy_line s d =
  stamp s (ts (get d "created_at"));
  let tx = get d "content" in
  match (get d "type", tx) with
  | `String "USER_INPUT", `String _ -> say s `User tx
  | `String "PLANNER_RESPONSE", `String x when strip x <> "" ->
      say s `Assistant tx
  | _ -> ()

let feed_line (agent : Agent.t) s d =
  match agent with
  | Claude -> claude_line s d
  | Codex -> codex_line s d
  | Pi -> pi_line s d
  | Gemini -> gemini_line s d
  | Copilot -> copilot_line s d
  | Agy -> agy_line s d
  | Vibe | Opencode -> ()

(* ---- files *)

let read_json_file ?(limit = 16 lsl 20) path =
  try
    let st = Unix.stat path in
    if st.Unix.st_size > limit then None
    else
      let ic = open_in_bin path in
      let data =
        Fun.protect
          ~finally:(fun () -> close_in_noerr ic)
          (fun () -> really_input_string ic (in_channel_length ic))
      in
      match
        Mesh_jsonl_value.decode
          { line_limits with max_bytes = max limit 1 }
          (String.trim data)
      with
      | Ok j -> Some j
      | Error _ -> None
  with Sys_error _ | Unix.Unix_error _ | End_of_file -> None

let is_sha s =
  String.length s = 64
  &&
  let ok = ref true in
  String.iter
    (fun c ->
      if not ((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) then ok := false)
    s;
  !ok

let is_gen_name n =
  String.length n = 16
  &&
  let ok = ref true in
  String.iter (fun c -> if c < '0' || c > '9' then ok := false) n;
  !ok

let readdir_opt d = try Some (Sys.readdir d) with Sys_error _ -> None

let vibe_manifest session_dir =
  let gens_dir = Filename.concat session_dir "generations" in
  let gens =
    match readdir_opt gens_dir with
    | None -> []
    | Some a ->
        List.sort
          (fun x y -> compare y x)
          (List.filter is_gen_name (Array.to_list a))
  in
  let manifest =
    match gens with
    | [] -> None
    | g :: _ ->
        read_json_file
          (Filename.concat (Filename.concat gens_dir g) "manifest.json")
  in
  match manifest with
  | Some (`Assoc _ as m) -> (
      match get m "checkpoint" with
      | `Assoc _ as cp -> (
          match get cp "chunks" with
          | `List l ->
              Some
                (List.filter_map
                   (function `String d when is_sha d -> Some d | _ -> None)
                   l)
          | _ -> None)
      | _ -> None)
  | _ -> None

let vibe_chunk ~session_dir digest =
  match
    read_json_file
      (Filename.concat
         (Filename.concat session_dir "chunks")
         (digest ^ ".json"))
  with
  | Some (`List items) ->
      Some
        (List.filter_map
           (fun item ->
             match item with
             | `Assoc _ -> (
                 match get item "message" with
                 | `Assoc _ as m -> (
                     match get m "role" with
                     | `String (("user" | "assistant") as r) ->
                         Some (r, parts (get m "content"))
                     | _ -> None)
                 | _ -> None)
             | _ -> None)
           items)
  | _ -> None

let vibe_plan ~session_dir indexed =
  match vibe_manifest session_dir with
  | None -> None
  | Some manifest ->
      let replace = not (List.for_all (fun h -> List.mem h manifest) indexed) in
      let seen = Hashtbl.create 16 in
      if not replace then List.iter (fun h -> Hashtbl.replace seen h ()) indexed;
      let got =
        List.filter_map
          (fun digest ->
            if Hashtbl.mem seen digest then None
            else (
              Hashtbl.replace seen digest ();
              match vibe_chunk ~session_dir digest with
              | Some t -> Some (digest, t)
              | None -> None))
          manifest
      in
      Some (replace, got)

let say_role s role tx =
  say s (if role = "user" then `User else `Assistant) (`String tx)

let vibe_read meta_path (entry_s, entry_inc) =
  (* returns the (state, inc) to store *)
  match read_json_file ~limit:(1 lsl 20) meta_path with
  | Some (`Assoc _ as meta)
    when match get meta "session_id" with `String i -> id_ok i | _ -> false ->
      let hashes = match entry_inc with Hashes h -> h | Oc _ -> [] in
      let plan = vibe_plan ~session_dir:(Filename.dirname meta_path) hashes in
      let s, hashes =
        match plan with
        | Some (true, _) -> (new_state Vibe, [])
        | _ -> (entry_s, hashes)
      in
      let as_dict v = match v with `Assoc _ -> v | _ -> `Assoc [] in
      let env = as_dict (get meta "environment")
      and config = as_dict (get meta "config") in
      let where_ =
        get env "working_directory" ||| get meta "origin_directory"
      in
      let model = get config "model_name" in
      s.id <- Some (str_exn (get meta "session_id"));
      s.cwd <- (match where_ with `String w -> w | _ -> "");
      s.sub <- truthy (get meta "parent_session_id");
      s.title <- clip (py_str (get meta "title" ||| `String "")) 160;
      s.started <- ts (get meta "start_time");
      s.updated <-
        (match truthy_ts (ts (get meta "end_time")) with
        | Some t -> Some t
        | None -> (
            try Some (Unix.stat meta_path).Unix.st_mtime
            with Unix.Unix_error _ -> None));
      s.models <- (match model with `String m -> [ m ] | _ -> []);
      let hashes = ref hashes in
      (match plan with
      | None -> ()
      | Some (_, got) ->
          List.iter
            (fun (digest, texts) ->
              List.iter (fun (role, tx) -> say_role s role tx) texts;
              hashes := !hashes @ [ digest ])
            got);
      (s, Hashes !hashes)
  | _ -> (entry_s, entry_inc)

let workspace_title path =
  match
    try Some (In_channel.with_open_bin path In_channel.input_all)
    with Sys_error _ -> None
  with
  | None -> ""
  | Some data when not (String.is_valid_utf_8 data) -> ""
  | Some data -> (
      let lines = splitlines data in
      let try_key key =
        List.find_map
          (fun line ->
            if has_prefix ~prefix:(key ^ ":") line then
              let rest =
                String.sub line
                  (String.length key + 1)
                  (String.length line - String.length key - 1)
              in
              let v = strip rest in
              let strip_quotes v =
                let n = String.length v in
                let i = ref 0 and j = ref n in
                while !i < !j && (v.[!i] = '"' || v.[!i] = '\'') do
                  incr i
                done;
                while !j > !i && (v.[!j - 1] = '"' || v.[!j - 1] = '\'') do
                  decr j
                done;
                String.sub v !i (!j - !i)
              in
              let v = strip_quotes v in
              if v <> "" && v.[0] <> '|' && v.[0] <> '>' then Some (clip v 160)
              else None
            else None)
          lines
      in
      match try_key "name" with
      | Some v -> v
      | None -> ( match try_key "summary" with Some v -> v | None -> ""))

let parent_name path n =
  (* Path(path).parents[n].name *)
  let rec up p k = if k = 0 then p else up (Filename.dirname p) (k - 1) in
  Filename.basename (up (Filename.dirname path) n)

let stem path =
  let b = Filename.basename path in
  match String.rindex_opt b '.' with
  | Some i when i > 0 -> String.sub b 0 i
  | _ -> b

let finish path agent s =
  match (agent : Agent.t) with
  | Claude -> s.id <- Some (stem path)
  | Agy when id_ok (parent_name path 2) -> s.id <- Some (parent_name path 2)
  | Agy -> ()
  | Copilot ->
      let dir = Filename.dirname path in
      s.id <-
        (match s.id with
        | Some _ as i -> i
        | None ->
            if id_ok (Filename.basename dir) then Some (Filename.basename dir)
            else None);
      let t = workspace_title (Filename.concat dir "workspace.yaml") in
      s.title <- (if t <> "" then t else s.title)
  | Gemini when s.cwd = "" -> (
      (* parents[1] of the session file is the <hash> directory *)
      let root =
        Filename.concat
          (Filename.dirname (Filename.dirname path))
          ".project_root"
      in
      match
        try Some (In_channel.with_open_bin root In_channel.input_all)
        with Sys_error _ -> None
      with
      | Some data when String.is_valid_utf_8 data ->
          let r = strip data in
          s.cwd <- (if String.length r > 0 && r.[0] = '/' then r else "")
      | _ -> ())
  | Gemini | Pi | Codex | Vibe | Opencode -> ()

let stat_stamp path (agent : Agent.t) =
  match Unix.stat path with
  | exception Unix.Unix_error _ -> None
  | st ->
      let ns f = int_of_float (Float.round (f *. 1e9)) in
      let mtime = ref (ns st.Unix.st_mtime) in
      if agent = Vibe then
        List.iter
          (fun name ->
            try
              let m =
                ns
                  (Unix.stat (Filename.concat (Filename.dirname path) name))
                    .Unix.st_mtime
              in
              if m > !mtime then mtime := m
            with Unix.Unix_error _ -> ())
          [ "generations"; "chunks" ];
      Some (!mtime, st.Unix.st_size)

let fingerprint fd offset =
  let start = max 0 (offset - 256) in
  let data =
    Mesh_safe_file.read_range fd ~offset:start ~length:(min offset 256)
  in
  Digestif.SHA1.(to_hex (digest_string data))

let rewritten path (agent : Agent.t) entry size =
  if size < entry.offset then true
  else if not (Agent.fingerprinted agent) then false
  else
    match
      Mesh_safe_file.with_regular path (fun fd st ->
          (st.Unix.st_ino, fingerprint fd entry.offset))
    with
    | Ok (ino, fp) -> Some ino <> entry.ino || Some fp <> entry.fp
    | Error _ -> false

let feed path agent entry =
  let s = entry.s in
  match
    Mesh_safe_file.with_regular path (fun fd st ->
        let splitter =
          Mesh_jsonl_lines.create ~max_line_bytes:line_limits.max_bytes ()
        in
        let buf = Bytes.create (1 lsl 20) in
        let pos = ref entry.offset in
        let on_line = function
          | Mesh_jsonl_lines.Too_long -> ()
          | Line l -> (
              match Mesh_jsonl_value.decode line_limits l with
              | Error _ -> ()
              | Ok d -> ( try feed_line agent s d with Bad_line -> ()))
        in
        let rec loop () =
          let n =
            Mesh_safe_file.read_at fd ~offset:!pos buf ~pos:0
              ~len:(Bytes.length buf)
          in
          if n > 0 then (
            pos := !pos + n;
            Mesh_jsonl_lines.feed splitter buf ~pos:0 ~len:n on_line;
            loop ())
        in
        loop ();
        let offset = entry.offset + Mesh_jsonl_lines.consumed splitter in
        let extra =
          if Agent.fingerprinted agent then
            (Some st.Unix.st_ino, Some (fingerprint fd offset))
          else (entry.ino, entry.fp)
        in
        (offset, extra))
  with
  | Ok (offset, (ino, fp)) -> { entry with offset; ino; fp }
  | Error e -> failwith (Mesh_safe_file.error_message e)

let fresh_entry ~rand agent =
  {
    stamp = Stamp.Ns 0;
    size = 0;
    offset = 0;
    s = new_state agent;
    inc = Hashes [];
    epoch = Epoch.fresh rand;
    ino = None;
    fp = None;
    g = 0;
  }

let vibe_checkpoint_changed path (entry : entry) =
  match vibe_manifest (Filename.dirname path) with
  | None -> false
  | Some manifest -> (
      match entry.inc with
      | Oc _ -> true
      | Hashes hashes ->
          manifest <> hashes
          && List.sort_uniq String.compare manifest
             <> List.sort_uniq String.compare hashes)

let parse ~rand path (agent : Agent.t) (old : entry option) =
  match stat_stamp path agent with
  | None -> None
  | Some (mtime, size) -> (
      let sig_ = Stamp.Ns mtime in
      match old with
      | Some e
        when Stamp.equal e.stamp sig_ && e.size = size
             (* A Vibe checkpoint can advance during the same directory tick. *)
             && (agent <> Vibe || not (vibe_checkpoint_changed path e)) ->
          old
      | _ ->
          let entry =
            match old with
            | None -> fresh_entry ~rand agent
            | Some e when rewritten path agent e size ->
                { (fresh_entry ~rand agent) with g = e.g }
            | Some e -> { e with s = copy_state e.s }
          in
          let entry =
            if agent = Vibe then
              let s, inc = vibe_read path (entry.s, entry.inc) in
              { entry with s; inc }
            else feed path agent entry
          in
          finish path agent entry.s;
          Some { entry with stamp = sig_; size })

let rec dir_size path =
  match Unix.lstat path with
  | exception Unix.Unix_error _ -> 0
  | { Unix.st_kind = Unix.S_DIR; _ } -> (
      match readdir_opt path with
      | None -> 0
      | Some a ->
          Array.fold_left
            (fun acc n -> acc + dir_size (Filename.concat path n))
            0 a)
  | { Unix.st_kind = Unix.S_REG; st_size; _ } -> st_size
  | { Unix.st_kind = Unix.S_LNK; _ } -> (
      try
        match Unix.stat path with
        | { Unix.st_kind = Unix.S_REG; st_size; _ } -> st_size
        | _ -> 0
      with Unix.Unix_error _ -> 0)
  | _ -> 0

let size_of ~path ~sid (agent : Agent.t) =
  let n = try (Unix.stat path).Unix.st_size with Unix.Unix_error _ -> 0 in
  match agent with
  | Vibe -> dir_size (Filename.dirname path)
  | Claude -> (
      match sid with
      | Some sid -> (
          let sub = Filename.concat (Filename.dirname path) sid in
          match Unix.stat sub with
          | { Unix.st_kind = Unix.S_DIR; _ } -> n + dir_size sub
          | _ -> n
          | exception Unix.Unix_error _ -> n)
      | None -> n)
  | Codex | Pi | Opencode | Gemini | Agy | Copilot -> n
