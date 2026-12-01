(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t

exception Hook_failure of string

type kind = Working | Done | Error | Waiting_question | Waiting_permission

let kind_to_wire = function
  | Working -> "working"
  | Done -> "done"
  | Error -> "error"
  | Waiting_question -> "waiting_question"
  | Waiting_permission -> "waiting_permission"

type command =
  | Claude
  | Gemini
  | Vibe
  | Agy of string
  | Copilot of string
  | Codex of string
  | Unknown

let command_of_args = function
  | [ "agy"; hook ] -> Agy hook
  | [ "claude" ] -> Claude
  | [ "gemini" ] -> Gemini
  | [ "copilot"; hook ] -> Copilot hook
  | [ "vibe" ] -> Vibe
  | "codex" :: (_ :: _ as rest) -> Codex (List.nth rest (List.length rest - 1))
  | _ -> Unknown

let max_text = 256

let code_points s =
  let n = ref 0 in
  String.iter (fun c -> if Char.code c land 0xC0 <> 0x80 then incr n) s;
  !n

module Event_id = struct
  type t = string

  let to_string t = t
end

module Detail = struct
  type t = (string * string) list

  let limit = 2048

  (* json.dumps(detail, separators=(",", ":"), ensure_ascii=False).encode() *)
  let escaped_size s =
    let n = ref 2 in
    String.iter
      (fun c ->
        match c with
        | '"' | '\\' | '\n' | '\r' | '\t' | '\b' | '\012' -> n := !n + 2
        | c when Char.code c < 0x20 -> n := !n + 6
        | _ -> incr n)
      s;
    !n

  let encoded_size fields =
    let body =
      List.fold_left
        (fun acc (k, v) -> acc + escaped_size k + 1 + escaped_size v)
        0 fields
    in
    2 + body + max 0 (List.length fields - 1)

  (* The string minus its last code point. *)
  let drop_last s =
    let i = ref (String.length s - 1) in
    while !i > 0 && Char.code s.[!i] land 0xC0 = 0x80 do
      decr i
    done;
    String.sub s 0 (max 0 !i)

  let rec make fields =
    if encoded_size fields <= limit then fields
    else
      let candidates =
        List.filter_map
          (fun (k, v) -> if v = "" then None else Some (String.length v, k))
          fields
      in
      match List.sort (fun a b -> compare b a) candidates with
      | [] -> []
      | (_, key) :: _ ->
          make
            (List.map
               (fun (k, v) -> if k = key then (k, drop_last v) else (k, v))
               fields)

  let fields t = t
end

type envelope = {
  kind : kind;
  at : float;
  detail : Detail.t;
  id : Event_id.t option;
}

let to_text e =
  let detail =
    `Assoc (List.map (fun (k, v) -> (k, `String v)) (Detail.fields e.detail))
  in
  let fields =
    [
      ("type", `String (kind_to_wire e.kind));
      ("at", `Float e.at);
      ("detail", detail);
    ]
    @
    match e.id with
    | Some id -> [ ("id", `String (Event_id.to_string id)) ]
    | None -> []
  in
  Py_json.dumps ~compact:true (`Assoc fields)

(* ---- the payload, read as Python reads it ---- *)

let member key = function `Assoc l -> List.assoc_opt key l | _ -> None
let is_dict = function `Assoc _ -> true | _ -> false

let text = function
  | Some (`String s) -> Some (Mesh_python_text.prefix ~code_points:max_text s)
  | _ -> None

let str_eq value s = match value with Some (`String v) -> v = s | _ -> false

(* dict.get(value) with a str-keyed table: an unhashable key raises. *)
let table_get table value =
  match value with
  | Some (`List _) -> raise (Hook_failure "unhashable type: 'list'")
  | Some (`Assoc _) -> raise (Hook_failure "unhashable type: 'dict'")
  | Some (`String s) -> List.assoc_opt s table
  | _ -> None

let event_id hook = function
  | Some candidate when code_points (hook ^ ":" ^ candidate) <= 64 ->
      Some (hook ^ ":" ^ candidate)
  | _ -> None

let hex = function '0' .. '9' | 'a' .. 'f' -> true | _ -> false

(* [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} *)
let uuid s =
  String.length s = 36
  &&
  let ok = ref true in
  String.iteri
    (fun i c ->
      if i = 8 || i = 13 || i = 18 || i = 23 then (if c <> '-' then ok := false)
      else if not (hex c) then ok := false)
    s;
  !ok

(* [0-9A-Za-z][0-9A-Za-z_-]{7,63} *)
let agy_conversation s =
  let alnum = function
    | '0' .. '9' | 'A' .. 'Z' | 'a' .. 'z' -> true
    | _ -> false
  in
  let n = String.length s in
  n >= 8 && n <= 64
  && alnum s.[0]
  &&
  let ok = ref true in
  String.iter
    (fun c -> if not (alnum c || c = '_' || c = '-') then ok := false)
    s;
  !ok

let session_if accepts = function
  | Some (`String s) when accepts s -> Some s
  | _ -> None

let opt key = function Some v -> [ (key, v) ] | None -> []

let claude payload ~at =
  match payload with
  | Some (`Assoc fields as p) when not (List.mem_assoc "agent_id" fields) ->
      let hook = member "hook_event_name" p in
      let tool = text (member "tool_name" p) in
      let classified =
        if str_eq hook "UserPromptSubmit" then
          Some (Working, member "prompt_id" p)
        else if str_eq hook "PreToolUse" then
          if tool = Some "AskUserQuestion" then None
          else Some (Working, member "tool_use_id" p)
        else if str_eq hook "PermissionRequest" then
          Some
            ( (if tool = Some "AskUserQuestion" then Waiting_question
               else Waiting_permission),
              member "prompt_id" p )
        else if str_eq hook "PostToolUse" then
          Some (Working, member "tool_use_id" p)
        else if
          str_eq hook "Stop" && member "background_tasks" p = Some (`List [])
        then Some (Done, member "prompt_id" p)
        else if str_eq hook "StopFailure" then Some (Error, member "prompt_id" p)
        else None
      in
      Option.map
        (fun (kind, ident) ->
          let hook = match hook with Some (`String h) -> h | _ -> "" in
          let error =
            if hook = "StopFailure" then text (member "error" p) else None
          in
          let detail =
            [ ("source", "claude"); ("hook", hook) ]
            @ opt "tool" tool
            @ opt "tool_use_id" (text (member "tool_use_id" p))
            @ opt "error" error
            @ opt "session" (session_if uuid (member "session_id" p))
          in
          let ident =
            match ident with Some (`String s) -> Some s | _ -> None
          in
          { kind; at; detail = Detail.make detail; id = event_id hook ident })
        classified
  | _ -> None

let codex payload ~at =
  match payload with
  | Some p when is_dict p && str_eq (member "type" p) "agent-turn-complete" ->
      let detail =
        [ ("source", "codex"); ("hook", "agent-turn-complete") ]
        @ opt "thread_id" (text (member "thread-id" p))
      in
      let ident =
        match member "turn-id" p with Some (`String s) -> Some s | _ -> None
      in
      Some
        {
          kind = Done;
          at;
          detail = Detail.make detail;
          id = event_id "agent-turn-complete" ident;
        }
  | _ -> None

let gemini_kinds =
  [
    ("BeforeAgent", Working);
    ("BeforeTool", Working);
    ("AfterTool", Working);
    ("AfterAgent", Done);
  ]

let gemini payload ~at =
  match payload with
  | Some p when is_dict p ->
      let hook = member "hook_event_name" p in
      let kind =
        if
          str_eq hook "Notification"
          && str_eq (member "notification_type" p) "ToolPermission"
        then Some Waiting_permission
        else table_get gemini_kinds hook
      in
      Option.map
        (fun kind ->
          let hook = match hook with Some (`String h) -> h | _ -> "" in
          let detail =
            [ ("source", "gemini"); ("hook", hook) ]
            @ opt "session" (text (member "session_id" p))
            @ opt "tool" (text (member "tool_name" p))
          in
          { kind; at; detail = Detail.make detail; id = None })
        kind
  | _ -> None

let agy ~hook payload ~at =
  match payload with
  | Some p when is_dict p ->
      let kind =
        if hook = "PreInvocation" then Some Working
        else if hook = "Stop" && str_eq (member "terminationReason" p) "error"
        then Some Error
        else if hook = "Stop" && member "fullyIdle" p = Some (`Bool true) then
          Some Done
        else None
      in
      Option.map
        (fun kind ->
          let detail =
            [ ("source", "agy"); ("hook", hook) ]
            @ opt "session"
                (session_if agy_conversation (member "conversationId" p))
          in
          { kind; at; detail = Detail.make detail; id = None })
        kind
  | _ -> None

let copilot_notifications =
  [
    ("permission_prompt", Waiting_permission);
    ("elicitation_dialog", Waiting_question);
  ]

let copilot ~hook payload ~at =
  match payload with
  | Some (`Assoc fields as p) when not (List.mem_assoc "agentId" fields) ->
      let kind =
        if
          List.mem hook
            [ "userPromptSubmitted"; "postToolUse"; "postToolUseFailure" ]
        then Some Working
        else if hook = "notification" then
          table_get copilot_notifications (member "notification_type" p)
        else if hook = "agentStop" then Some Done
        else if
          hook = "errorOccurred" && member "recoverable" p = Some (`Bool false)
        then Some Error
        else None
      in
      Option.map
        (fun kind ->
          let detail =
            [ ("source", "copilot"); ("hook", hook) ]
            @ opt "tool" (text (member "toolName" p))
            @ opt "session" (session_if uuid (member "sessionId" p))
          in
          let stamp =
            match member "timestamp" p with
            | Some (`Int n) -> Some (string_of_int n)
            | Some (`Intlit digits) -> Some digits
            | _ -> None
          in
          { kind; at; detail = Detail.make detail; id = event_id hook stamp })
        kind
  | _ -> None

let vibe_notifications =
  [
    ("approval_requested", Waiting_permission);
    ("question_asked", Waiting_question);
    ("turn_completed", Done);
    ("turn_failed", Error);
  ]

let vibe payload ~at =
  match payload with
  | Some (`Assoc _ as p)
    when not
           (Py_value.truthy
              (Option.value (member "parent_session_id" p) ~default:`Null)) ->
      let hook = member "hook_event_name" p in
      let kind =
        if str_eq hook "notification" then
          table_get vibe_notifications (member "notification_type" p)
        else if
          List.exists (str_eq hook) [ "pre_agent"; "pre_tool"; "post_tool" ]
        then Some Working
        else if str_eq hook "session_start" then Some Done
        else None
      in
      Option.map
        (fun kind ->
          let hook = match hook with Some (`String h) -> h | _ -> "" in
          let detail =
            [ ("source", "vibe"); ("hook", hook) ]
            @ opt "session" (session_if uuid (member "session_id" p))
            @ opt "tool" (text (member "tool_name" p))
          in
          { kind; at; detail = Detail.make detail; id = None })
        kind
  | _ -> None

let agy_answer hook = if hook = "Stop" then {|{"decision":"allow"}|} else "{}"
