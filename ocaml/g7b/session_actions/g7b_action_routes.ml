(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

type request = {
  meth : string;
  query : (string * string) list;
  headers : (string * string) list;
  body : string;
  match_info : (string * string) list;
}

let header r name =
  let name = String.lowercase_ascii name in
  List.find_map (fun (k, v) -> if String.lowercase_ascii k = name then Some v else None) r.headers

let content_type r =
  match header r "Content-Type" with
  | None -> "application/octet-stream"
  | Some v ->
      let v = match String.index_opt v ';' with Some i -> String.sub v 0 i | None -> v in
      String.lowercase_ascii (String.trim v)

let rec has_duplicates (j : Yojson.Safe.t) =
  match j with
  | `Assoc l ->
      let keys = List.map fst l in
      List.length (List.sort_uniq String.compare keys) <> List.length keys
      || List.exists (fun (_, v) -> has_duplicates v) l
  | `List l -> List.exists has_duplicates l
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ -> false

(* json.loads of the body's bytes: text that is not UTF-8 is refused, as are
   comments and keys that are not strings (the prescan), and repeated keys. *)
let accounts_unique_object text =
  if not (String.is_valid_utf_8 text) then None
  else
  match Mesh_jsonl_value.prescan ~max_depth:Mesh_jsonl_value.default_limits.max_depth text with
  | Error _ -> None
  | Ok () -> (
      match Yojson.Safe.from_string (Mesh_jsonl_value.replace_lone_surrogates text) with
      | exception Yojson.Json_error _ -> None
      | j -> if has_duplicates j then None else Some j)

type unchecked
type matched

module Evidence = struct
  type 'state t = json

  let of_json j = j
  let to_json j = j
end

module Released = struct
  type t = Released
end

module type ENV = sig
  include G7b_switch.ENV

  type owner
  type agent
  type claim

  val agent_context : request -> (agent * json) G7b_error.r
  val owner_cookie : request -> owner G7b_error.r
  val same_origin : request -> bool
  val control_status : json -> json G7b_error.r

  val create :
    source:json ->
    json ->
    current_account:string option ->
    conversation:json option ->
    switch_binding:json option ->
    unique_active_switch:bool ->
    (json, string) result G7b_error.r

  val own : string -> json -> json option G7b_error.r
  val approve_operator_restart : json -> (json, string) result G7b_error.r
  val status : string -> json option G7b_error.r
  val existing_decision : string -> approve:bool -> claim_nonce:string -> json option G7b_error.r

  val decide :
    string ->
    approve:bool ->
    claim_nonce:string ->
    approved_options:string list option ->
    options_revision:json ->
    ((json, [ `Missing | `Lease_lost | `Conflict | `Invalid ]) result, string) result G7b_error.r

  val claim : string -> tab_nonce:string -> claim_nonce:string option -> (claim option, string) result G7b_error.r
  val claim_json : claim -> json
  val decide_claimed : string -> claim -> (json option, string) result G7b_error.r
  val new_token : unit -> string
  val launch_options : unit -> string * (string -> string list G7b_error.r)
  val schedule : string -> unit
  val run_scheduled : string -> json G7b_error.r
  val task_running : string -> bool
  val task_running_hashed : string -> bool
  val with_recovery_lock : (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  val read_bounded : string -> (string, [ `Missing | `Error ]) result G7b_error.r
  val unlink : Released.t -> string -> unit G7b_error.r
  val proc_start : json -> json G7b_error.r
  val profiles_list : unit -> json option G7b_error.r
  val assert_target_gone : json option -> unit G7b_error.r
  val recover_opencode_checkpoint : json option -> json -> unit G7b_error.r
  val sleep : float -> unit G7b_error.r
end

let added_create_fields = [ "cwd"; "command"; "initial_prompt"; "effort"; "title"; "folder" ]

let needs_reviewed_details item =
  match G7b_py.get_or_null item "action" with
  | `String "create" ->
      List.exists (fun key -> G7b_py.get_or_null item key <> `Null) ("account" :: added_create_fields)
  | `String "assign_folder" -> true
  | _ -> false

let public item =
  let keys =
    [ "id"; "action"; "source"; "preset"; "name"; "model"; "account"; "from_account"; "state"; "created_at"; "result";
      "lease_expires_at" ]
  in
  let base = List.map (fun k -> (k, G7b_py.item item k)) keys in
  let optional fields =
    List.filter_map
      (fun key -> match G7b_py.get_or_null item key with `Null -> None | v -> Some (key, v))
      fields
  in
  let extra =
    match G7b_py.item item "action" with
    | `String "create" -> optional added_create_fields
    | `String "settings" -> [ ("effort", G7b_py.item item "effort") ]
    | `String "assign_folder" -> optional [ "folder" ]
    | _ -> []
  in
  `Assoc (base @ extra)

let reply_of = function Some item -> public item | None -> `Null
let json_reply ?status ?(no_store = false) body = Ok (G7b_body.json ?status ~no_store body)
let keys_of = function `Assoc l -> List.sort_uniq String.compare (List.map fst l) | _ -> []
let is_str = function `String _ -> true | _ -> false
let is_bool = function `Bool _ -> true | _ -> false
let str_of j = match j with `String s -> s | _ -> raise (G7b_py.Crash "not a string")
let all p s = String.for_all p s
let alnum c = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')

let account_re = function
  | `String s ->
      String.length s >= 1 && String.length s <= 32 && all (fun c -> (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c = '-') s
  | _ -> false

let conversation_re = function
  | `String s ->
      let n = String.length s in
      n >= 8 && n <= 64 && alnum s.[0] && all (fun c -> alnum c || c = '_' || c = '-') s
  | _ -> false

let ses_re = function `String s -> String.length s >= 5 && String.length s <= 100 && String.sub s 0 4 = "ses_" && all alnum (String.sub s 4 (String.length s - 4)) | _ -> false

let positive_number j =
  match j with
  | (`Int _ | `Intlit _ | `Float _) when G7b_py.finite_number j -> (
      match j with `Int i -> i > 0 | `Intlit s -> s.[0] <> '-' | `Float f -> f > 0. | _ -> false)
  | _ -> false

let ulen s =
  let rec go i n = if i >= String.length s then n else go (i + Uchar.utf_decode_length (String.get_utf_8_uchar s i)) (n + 1) in
  go 0 0

let accounts_refusal status code =
  json_reply ~status ~no_store:true
    (`Assoc [ ("http_status", `Int status); ("version", `Int 1); ("ok", `Bool false); ("code", `String code) ])

let sha256 s = Digestif.SHA256.(to_hex (digest_string s))

module Make (E : ENV) = struct
  module W = G7b_switch.Make (E)

  let match_id r = match List.assoc_opt "request_id" r.match_info with Some s -> s | None -> ""

  (* ---- an agent's request ---- *)

  let action_source r =
    let* _agent, source = E.agent_context r in
    let* listed = E.host (G7b_host.op "list" []) in
    guard @@ fun () ->
    let raw =
      List.find_opt
        (fun item ->
          G7b_py.eq (G7b_py.item item "name") (G7b_py.item source "id")
          && G7b_py.eq (G7b_py.item item "created") (G7b_py.item source "created"))
        (G7b_py.list_items listed)
    in
    match (raw, source) with
    | None, _ -> Error (conflict "Requesting session replaced")
    | Some raw, `Assoc l ->
        let cwd = G7b_py.item raw "cwd" in
        Ok
          (`Assoc
            (if List.mem_assoc "cwd" l then List.map (fun (k, v) -> if k = "cwd" then (k, cwd) else (k, v)) l
             else l @ [ ("cwd", cwd) ]))
    | Some _, _ -> Error (Crash "TypeError mapping")

  let request r =
    let* source = action_source r in
    guard @@ fun () ->
    if r.meth = "GET" then
      let names = List.sort_uniq String.compare (List.map fst r.query) in
      if names = [ "view" ] && List.map snd r.query = [ "control" ] then
        let* status = E.control_status source in
        json_reply ~no_store:true (`Assoc [ ("control", status) ])
      else if names <> [ "id" ] then Error (bad_request "Request ID required")
      else
        let* item = E.own (List.assoc "id" r.query) source in
        guard @@ fun () ->
        match item with
        | None -> Error (http Not_found)
        | Some item -> json_reply ~no_store:true (`Assoc [ ("request", public item) ])
    else
      let* body = G7b_body.json_object r.body in
      let* () = if has_duplicates body then Error (bad_request "Invalid request fields") else Ok () in
      let* body, current, binding =
        if G7b_py.eq (G7b_py.get_or_null body "action") (`String "switch_account") && keys_of body = [ "account"; "action" ]
        then
          let* choice, current, binding = W.switch_request source body in
          Ok (choice, Some current, binding)
        else Ok (body, None, None)
      in
      guard @@ fun () ->
      let action = G7b_py.get_or_null body "action" in
      let* () =
        if action = `String "create" && needs_reviewed_details body then W.validate_create body else Ok ()
      in
      let* conversation =
        if action = `String "settings" then
          let* entry = W.session_control_entry source in
          guard @@ fun () ->
          match W.session_control_conversation source entry with
          | None ->
              Error
                (conflict
                   "Settings changes require a supported agent, an exact conversation and an allowed working directory")
          | Some conversation ->
              let entry = Option.get entry in
              let argv = G7b_py.get_or_null (G7b_py.item entry "agent") "argv" in
              let* _ =
                E.settings_program ~mode:"inspect" ~agent:(str_of (G7b_py.item source "agent"))
                  ~argv:(if G7b_py.truthy argv then argv else `List []) []
              in
              Ok (Some conversation)
        else Ok None
      in
      let* created =
        E.create ~source body ~current_account:current ~conversation ~switch_binding:binding ~unique_active_switch:false
      in
      guard @@ fun () ->
      match created with
      | Error message -> Error (bad_request message)
      | Ok item ->
          if G7b_py.get_or_null item "state" = `String "approved" then E.schedule (str_of (G7b_py.item item "id"));
          json_reply ~status:202 ~no_store:true (`Assoc [ ("request", public item) ])

  (* ---- the owner's decision and claim ---- *)

  let decision (_ : E.owner) r =
    let request_id = match_id r in
    let* body = G7b_body.json_object r.body in
    guard @@ fun () ->
    let keys = keys_of body in
    if
      has_duplicates body
      || List.exists (fun k -> not (List.mem k [ "approve"; "claim_nonce"; "options_revision"; "reviewed_details"; "reviewed_title"; "reviewed_folder"; "reviewed_yolo" ])) keys
      || not (is_bool (G7b_py.get_or_null body "approve"))
      || not (is_str (G7b_py.get_or_null body "claim_nonce"))
      || (List.mem "options_revision" keys && not (is_str (G7b_py.get_or_null body "options_revision")))
      || (List.mem "reviewed_title" keys && not (is_str (G7b_py.get_or_null body "reviewed_title")))
      || (List.mem "reviewed_folder" keys && not (is_str (G7b_py.get_or_null body "reviewed_folder")))
      || (List.mem "reviewed_yolo" keys && G7b_py.get_or_null body "reviewed_yolo" <> `Bool true)
      || (List.mem "reviewed_details" keys && G7b_py.get_or_null body "reviewed_details" <> `Bool true)
    then Error (bad_request "Invalid decision")
    else
      let approve = G7b_py.is_true (G7b_py.item body "approve") in
      let claim_nonce = str_of (G7b_py.item body "claim_nonce") in
      let* item = E.existing_decision request_id ~approve ~claim_nonce in
      let* item =
        match item with
        | Some item -> Ok (`Item item)
        | None -> (
            let* current = E.status request_id in
            guard @@ fun () ->
            let is_create =
              match current with Some c -> G7b_py.eq (G7b_py.item c "action") (`String "create") | None -> false
            in
            let title = Option.fold ~none:`Null ~some:(fun row -> G7b_py.get_or_null row "title") current in
            let create_folder =
              if is_create then Option.fold ~none:`Null ~some:(fun row -> G7b_py.get_or_null row "folder") current else `Null
            in
            let yolo = Option.fold ~none:false ~some:(fun row ->
              G7b_py.get_or_null row "preset" = `String "codex-yolo" ||
              G7b_py.get_or_null row "action" = `String "allow_yolo") current in
            if approve && yolo && G7b_py.get_or_null body "reviewed_yolo" <> `Bool true then
              Error (bad_request "Review the YOLO warning in an updated Mesh page before approving")
            else if approve && title <> `Null && G7b_py.get_or_null body "reviewed_title" <> title then
              Error (bad_request "Review the session title in an updated Mesh page before approving")
            else if approve && is_create && create_folder <> `Null && G7b_py.get_or_null body "reviewed_folder" <> create_folder then
              Error (bad_request "Review the session list folder in an updated Mesh page before approving")
            else if approve && Option.fold ~none:false ~some:needs_reviewed_details current && not (List.mem "reviewed_details" keys) then
              Error (bad_request "Review the session request details in an updated Mesh page before approving")
            else if approve && is_create && not (List.mem "options_revision" keys) then
              Error (bad_request "Launch options revision required")
            else
              let revision, stored_options = E.launch_options () in
              if approve && is_create && not (G7b_py.eq (G7b_py.item body "options_revision") (`String revision)) then
                Ok (`Stale revision)
              else
                let* options =
                  if approve && is_create then
                    Result.map Option.some (stored_options (str_of (G7b_py.item (Option.get current) "preset")))
                  else Ok None
                in
                let* decided =
                  E.decide request_id ~approve ~claim_nonce ~approved_options:options
                    ~options_revision:(G7b_py.get_or_null body "options_revision")
                in
                match decided with
                | Ok (Ok item) -> Ok (`Item item)
                | Ok (Error reason) -> Ok (`Refused reason)
                | Error m -> Error (Crash ("ValueError " ^ m)))
      in
      match item with
      | `Stale revision ->
          json_reply ~status:409 ~no_store:true (`Assoc [ ("error", `String "stale-options"); ("revision", `String revision) ])
      | `Refused reason ->
          (* [error] is the code a page reacts to; [message] keeps the text this refusal always carried *)
          let status, code =
            match reason with
            | `Missing -> (404, "request-missing")
            | `Lease_lost -> (409, "lease-lost")
            | `Conflict -> (409, "decision-conflict")
            | `Invalid -> (409, "decision-invalid")
          in
          json_reply ~status ~no_store:true
            (`Assoc [ ("error", `String code); ("message", `String "Request missing, lease lost or incompatible decision") ])
      | `Item item ->
          guard @@ fun () ->
          if not approve then json_reply (`Assoc [ ("request", public item) ])
          else
            let state = G7b_py.item item "state" in
            if not (G7b_py.eq state (`String "approved")) then
              json_reply
                ~status:(if G7b_py.eq state (`String "executing") then 202 else 200)
                ~no_store:true
                (`Assoc [ ("request", public item) ])
            else
              let* finished = E.run_scheduled request_id in
              guard @@ fun () -> json_reply (`Assoc [ ("request", reply_of (if finished = `Null then None else Some finished)) ])

  let claim (_ : E.owner) r =
    let request_id = match_id r in
    let* body = G7b_body.json_object r.body in
    guard @@ fun () ->
    let keys = keys_of body in
    if
      (keys <> [ "tab_nonce" ] && keys <> [ "claim_nonce"; "tab_nonce" ])
      || (not (is_str (G7b_py.item body "tab_nonce")))
      || (List.mem "claim_nonce" keys && not (is_str (G7b_py.item body "claim_nonce")))
    then Error (bad_request "Invalid tab identity")
    else
      let* claimed =
        E.claim request_id ~tab_nonce:(str_of (G7b_py.item body "tab_nonce"))
          ~claim_nonce:(match G7b_py.get_or_null body "claim_nonce" with `String s -> Some s | _ -> None)
      in
      guard @@ fun () ->
      match claimed with
      | Error message -> Error (bad_request message)
      | Ok None -> (
          let* status = E.status request_id in
          guard @@ fun () ->
          match status with
          | None -> Error (http Not_found)
          | Some status -> json_reply ~status:409 ~no_store:true (`Assoc [ ("request", public status) ]))
      | Ok (Some c) -> (
          match E.claim_json c with
          | `Assoc l when List.mem_assoc "request" l ->
              json_reply ~no_store:true
                (`Assoc
                  (List.map
                     (fun (k, v) -> if k = "request" then (k, reply_of (if v = `Null then None else Some v)) else (k, v))
                     l))
          | j -> json_reply ~no_store:true j)

  (* ---- the owner's fence recovery ---- *)

  (* [_release_native_fence]: [Ok (Error message)] is its [NativeFenceRecoveryRequired]. *)
  let release (fence : matched Evidence.t) : (Released.t, string) result G7b_error.r =
    let rec attempt n =
      if n = 0 then Ok (Error "Control input did not drain")
      else
        match E.host (`Assoc (("op", `String "switch_input_release") :: Yojson.Safe.Util.to_assoc fence)) with
        | Error Cancelled -> Error Cancelled
        | Error _ -> Ok (Error "Release outcome uncertain")
        | Ok reply ->
            if G7b_py.ok_true reply then Ok (Ok Released.Released)
            else
              let reason = if G7b_py.is_dict reply then G7b_py.get_or_null reply "reason" else `Null in
              if G7b_py.eq reason (`String "fence_mismatch") then
                Ok (Error "Fence may already be released or held by another owner")
              else if not (G7b_py.eq reason (`String "control_pending")) then Ok (Error "Fence release refused")
              else
                let* () = E.sleep 0.05 in
                attempt (n - 1)
    in
    attempt 100

  let recover_fence (_ : E.owner) r =
    let request_id = match_id r in
    let* body = G7b_body.json_object r.body in
    let abandon = G7b_py.eq body (`Assoc [ ("action", `String "abandon_opencode_checkpoint") ]) && keys_of body = [ "action" ] in
    if (not abandon) && not (G7b_py.eq body (`Assoc [ ("action", `String "release_fence") ]) && keys_of body = [ "action" ])
    then Error (bad_request "Explicit fence release required")
    else
      E.with_recovery_lock @@ fun () ->
      guard @@ fun () ->
      let orphan =
        let n = String.length request_id in
        if n = 71 && String.sub request_id 0 7 = "sha256-" then
          let h = String.sub request_id 7 64 in
          if all (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) h then Some h else None
        else None
      in
      let running = match orphan with Some h -> E.task_running_hashed h | None -> E.task_running request_id in
      if running then Error (conflict "Switch is still executing")
      else
        let* item = match orphan with Some _ -> Ok None | None -> E.status request_id in
        guard @@ fun () ->
        if
          match item with
          | Some i -> (
              match G7b_py.get_or_null i "action" with
              | `String "switch_account" -> false
              | _ -> true)
          | None -> false
        then Error (http Not_found)
        else
          let stem = match orphan with Some h -> h | None -> sha256 request_id in
          let base = Filename.concat (Filename.concat E.conf_dir "switch-fences") stem in
          let path = base ^ ".json" and checkpoint = base ^ ".checkpoint" in
          let* saved =
            match E.read_bounded path with
            | Ok (Error (`Missing | `Error)) | Error (Crash _ | Os_error _) -> Ok None
            | Ok (Ok text) -> Ok (match G7b_body.decode text with Ok j -> Some j | Error _ -> None)
            | Error e -> Error e
          in
          match saved with
          | None -> Error (http Not_found ~text:"No recoverable fence evidence")
          | Some saved -> (
              let source =
                match item with
                | Some i -> Some (match G7b_py.get_or_null i "source" with s when G7b_py.truthy s -> s | _ -> `Assoc [])
                | None -> None
              in
              if
                (not (G7b_py.is_dict saved))
                || keys_of saved <> [ "created"; "creation_receipt"; "fence_id"; "name" ]
                || (match source with
                   | Some s ->
                       (not (G7b_py.eq (G7b_py.get_or_null saved "name") (G7b_py.get_or_null s "id")))
                       || not (G7b_py.eq (G7b_py.get_or_null saved "created") (G7b_py.get_or_null s "created"))
                   | None -> false)
                || (not (is_str (G7b_py.get_or_null saved "creation_receipt")))
                || not (is_str (G7b_py.get_or_null saved "fence_id"))
              then Error (conflict "Fence evidence does not match the request")
              else
                let* rows = E.host (G7b_host.op "list_bound" []) in
                let matches =
                  match rows with
                  | `List rows ->
                      List.filter
                        (fun row ->
                          G7b_py.is_dict row
                          && G7b_py.eq (G7b_py.get_or_null row "name") (G7b_py.item saved "name")
                          && G7b_py.eq (G7b_py.get_or_null row "creation_receipt") (G7b_py.item saved "creation_receipt"))
                        rows
                  | _ -> []
                in
                match matches with
                | [ terminal ] when G7b_py.finite_number (G7b_py.get_or_null terminal "created") -> (
                    let inspected =
                      let* evidence = E.read_bounded checkpoint in
                      let* evidence =
                        match evidence with
                        | Error `Missing -> Ok None
                        | Error `Error -> Error (Os_error "read")
                        | Ok text -> (
                            match G7b_body.decode text with
                            | Error _ -> Error (Crash "ValueError")
                            | Ok evidence ->
                                guard @@ fun () ->
                                if
                                  (not (G7b_py.eq (G7b_py.item evidence "fence_id") (G7b_py.item saved "fence_id")))
                                  || not (G7b_py.eq (G7b_py.item evidence "created") (G7b_py.item terminal "created"))
                                then Error (Crash "ValueError: another incarnation")
                                else Ok (Some evidence))
                      in
                      if abandon then E.assert_target_gone evidence else E.recover_opencode_checkpoint evidence saved
                    in
                    match inspected with
                    | Error Cancelled -> Error Cancelled
                    | Error _ ->
                        Error
                          (conflict
                             (if abandon then "OpenCode target exit could not be confirmed; fence was not released"
                              else "OpenCode target checkpoint could not be repaired; fence was not released"))
                    | Ok () -> (
                        let (fence : matched Evidence.t) =
                          match saved with
                          | `Assoc l ->
                              `Assoc (List.map (fun (k, v) -> if k = "created" then (k, G7b_py.item terminal "created") else (k, v)) l)
                          | other -> other
                        in
                        let* released = release fence in
                        match released with
                        | Error "Fence may already be released or held by another owner" ->
                            Error
                              (conflict "Fence may already be released or held by another owner; inspect before another action")
                        | Error _ -> Error (unavailable "Fence release could not be confirmed; inspect before another action")
                        | Ok token ->
                            let* () = if abandon then Ok () else E.unlink token checkpoint in
                            let* () = E.unlink token path in
                            json_reply ~no_store:true (`Assoc [ ("ok", `Bool true) ])))
                | _ -> Error (conflict "Original terminal not found; fence was not released"))

  (* ---- browser-initiated actions ---- *)

  let browser_only r =
    let* owner = E.owner_cookie r in
    let site = Option.value (header r "Sec-Fetch-Site") ~default:"same-origin" in
    if (not (E.same_origin r)) || not (site = "same-origin" || site = "none") then Error (http Forbidden) else Ok owner

  let operator_restart r =
    let* _owner = browser_only r in
    let invalid = Error (bad_request "Invalid restart selection") in
    if r.query <> [] || content_type r <> "application/json" || String.length r.body > 4096 then invalid
    else
      match accounts_unique_object r.body with
      | Some body when keys_of body = [ "conversation"; "created"; "id"; "pid" ] -> (
          let created = G7b_py.item body "created" in
          match (G7b_py.item body "id", G7b_py.item body "conversation", G7b_py.item body "pid") with
          | ((`String name as id), (`String _ as conversation), (`Int process as pid))
            when G7b_body.valid_name name && positive_number created && conversation_re conversation && process > 0 ->
              let* source = W.operator_restart_source ~id ~created ~conversation ~pid in
              let* approved = E.approve_operator_restart source in
              (match approved with
              | Error message -> Error (conflict message)
              | Ok item ->
                  let* result = E.run_scheduled (str_of (G7b_py.item item "id")) in
                  json_reply ~no_store:true
                    (`Assoc
                       [ ("state", G7b_py.get_or_null result "state"); ("result", G7b_py.get_or_null result "result") ]))
          | _ -> invalid)
      | _ -> invalid

  let operator_switch_status r =
    let* _owner = browser_only r in
    if r.query <> [] then Error (http Bad_request)
    else
      let* item = E.status (match_id r) in
      guard @@ fun () ->
      match item with
      | Some item
        when G7b_py.eq (G7b_py.item item "action") (`String "switch_account")
             && G7b_py.eq
                  (G7b_py.get_or_null
                     (match G7b_py.get_or_null item "switch_binding" with b when G7b_py.truthy b -> b | _ -> `Assoc [])
                     "initiator")
                  (`String "operator") ->
          json_reply ~no_store:true (`Assoc [ ("request", public item) ])
      | Some _ | None -> Error (http Not_found)

  let ascii_space c = c = ' ' || c = '\t' || c = '\n' || c = '\r' || c = '\011' || c = '\012'

  let starts_with_brace body =
    let n = String.length body in
    let rec go i = if i < n && ascii_space body.[i] then go (i + 1) else i < n && body.[i] = '{' in
    go 0

  let profile_policy = function
    | `String known_agent -> E.profile_policy ~known_agent
    | _ -> None

  let named_profile = function
    | Some { G7b_launch.mode = (Prepared_profile _ | Receipt_profile); _ } -> true
    | Some _ | None -> false

  let valid_selection body =
    match body with
    | `Assoc _ when keys_of body = [ "source"; "target" ] ->
        let expected = G7b_py.item body "source" and target = G7b_py.item body "target" in
        let e k = G7b_py.item expected k and t k = G7b_py.item target k in
        G7b_py.is_dict expected
        && (let fields = [ "account"; "agent"; "agent_pid"; "agent_started"; "context_revision"; "conversation"; "created"; "id" ] in
            keys_of expected = fields
            || (keys_of expected = fields @ [ "interrupt" ] && G7b_py.is_true (e "interrupt")
                && e "agent" <> `String "opencode"))
        && G7b_py.is_dict target
        && keys_of target = [ "context_revision"; "id"; "label" ]
        && (match e "id" with `String s -> G7b_body.valid_name s | _ -> false)
        && positive_number (e "created")
        && Option.is_some (profile_policy (e "agent"))
        && account_re (e "account")
        && G7b_switch.accounts_digest (e "context_revision")
        && is_str (e "conversation")
        && (match profile_policy (e "agent") with
            | Some { mode = G7b_launch.Receipt_profile; _ } -> ses_re (e "conversation")
            | Some _ | None -> conversation_re (e "conversation"))
        && (match e "agent_pid" with `Int i -> i > 0 | `Intlit s -> s.[0] <> '-' | _ -> false)
        && positive_number (e "agent_started")
        && account_re (t "id")
        && (match t "label" with `String l -> ulen l > 0 && ulen l <= 64 | _ -> false)
        && G7b_switch.accounts_digest (t "context_revision")
    | _ -> false

  let raw_of listed id created =
    List.find_opt
      (fun row ->
        G7b_py.is_dict row && G7b_py.eq (G7b_py.get_or_null row "name") id && G7b_py.eq (G7b_py.get_or_null row "created") created)
      (G7b_py.list_items listed)

  let meta_rev raw = G7b_py.get_or_null (G7b_py.meta raw) "account_context_revision"
  let account_or_default raw = match G7b_switch.session_account raw with Some a -> a | None -> "default"
  let agent_field entry k = G7b_py.get_or_null (G7b_py.item entry "agent") k

  let operator_switch r =
    let* _owner = browser_only r in
    if r.query <> [] then Error (bad_request "Unexpected switch query")
    else if content_type r <> "application/json" then accounts_refusal 415 "unsupported-media-type"
    else if String.length r.body > 16384 then accounts_refusal 413 "request-too-large"
    else if not (starts_with_brace r.body) then accounts_refusal 400 "invalid-request"
    else
      match accounts_unique_object r.body with
      | None -> Error (bad_request "Invalid switch selection")
      | Some body when not (guard (fun () -> Ok (valid_selection body)) = Ok true) ->
          Error (bad_request "Invalid switch selection")
      | Some body -> (
          guard @@ fun () ->
          let expected = G7b_py.item body "source" and target = G7b_py.item body "target" in
          let e k = G7b_py.item expected k and t k = G7b_py.item target k in
          let agent = str_of (e "agent") and account = str_of (e "account") in
          if
            (not (W.native_switch_platform_qualified agent))
            || (not (E.native_profile_mode ()))
            || G7b_py.eq (t "id") (`String "default")
            || G7b_py.eq (t "id") (e "account")
            || (named_profile (profile_policy (e "agent")) && account = "default")
          then Error (conflict "Native account switch unavailable")
          else
            let* listed = E.host (G7b_host.op "list" []) in
            guard @@ fun () ->
            match raw_of listed (e "id") (e "created") with
            | Some raw
              when G7b_py.eq (G7b_py.get_or_null (G7b_py.meta raw) "known_agent") (e "agent")
                   && W.native_switch_available (e "agent") raw
                   && account_or_default raw = account
                   && G7b_py.eq (meta_rev raw) (e "context_revision") -> (
                let source =
                  `Assoc [ ("id", e "id"); ("created", e "created"); ("agent", e "agent"); ("cwd", G7b_py.item raw "cwd") ]
                in
                let described = E.describe listed in
                let entry = W.session_action_entry described source in
                let interrupt = G7b_py.is_true (G7b_py.get_or_null expected "interrupt") in
                let status_matches entry =
                  G7b_relaunch.operator_status_matches ~interrupt (agent_field entry "status")
                in
                let foreground_unavailable () =
                  json_reply ~status:409 ~no_store:true (`Assoc [ ("refused", `String "foreground_unavailable") ])
                in
                match entry with
                | Some entry when not (status_matches entry) -> foreground_unavailable ()
                | _ -> (
                    let eligible_foreground entry =
                      status_matches entry
                      && G7b_py.is_true (agent_field entry "foreground")
                      && G7b_py.eq (agent_field entry "pid") (e "agent_pid")
                      && G7b_py.eq (agent_field entry "started") (e "agent_started")
                    in
                    match entry with
                    | Some entry
                      when eligible_foreground entry
                           && G7b_py.eq (Option.value (W.switch_conversation described source) ~default:`Null) (e "conversation")
                      -> (
                        let* initial =
                          E.switch_profile_context ~account:(e "account") ~kind:agent ~revision:(e "context_revision")
                            ~observed:(G7b_py.item entry "agent") ~source:raw ()
                        in
                        let initial = E.context_json initial in
                        guard @@ fun () ->
                        let initial_pid = G7b_py.get_or_null initial "process_pid" in
                        let* started = E.proc_start (e "agent_pid") in
                        if not (G7b_py.eq initial_pid (e "agent_pid") && G7b_py.eq started (e "agent_started")) then
                          Error (conflict "Foreground process changed")
                        else
                          let* profiles = E.profiles_list () in
                          guard @@ fun () ->
                          let backend = match profile_policy (e "agent") with
                            | Some policy -> policy.backend | None -> agent in
                          let offered =
                            match profiles with
                            | Some p when G7b_py.truthy p && G7b_py.truthy (G7b_py.item p "ok") ->
                                List.exists
                                  (fun p ->
                                    G7b_py.eq (G7b_py.item p "backend") (`String backend)
                                    && G7b_py.eq (G7b_py.item p "id") (t "id")
                                    && G7b_py.eq (G7b_py.item p "label") (t "label")
                                    && G7b_py.eq (G7b_py.item p "context_revision") (t "context_revision")
                                    && G7b_py.truthy (G7b_py.item p "enabled")
                                    && not (G7b_py.truthy (G7b_py.get_or_null p "managed")))
                                  (G7b_py.list_items (G7b_py.item (G7b_py.item p "data") "profiles"))
                            | Some _ | None -> false
                          in
                          if not offered then Error (conflict "Target profile unavailable or changed")
                          else
                            let* choice, current, binding =
                              W.switch_request source (`Assoc [ ("action", `String "switch_account"); ("account", t "id") ])
                            in
                            guard @@ fun () ->
                            let binding_ok =
                              current = account
                              &&
                              match binding with
                              | Some b when G7b_py.truthy b ->
                                  let bk k = G7b_py.item b k in
                                  G7b_py.eq (bk "backend") (e "agent")
                                  && G7b_py.eq (bk "conversation") (e "conversation")
                                  && G7b_py.eq (bk "agent_pid") (G7b_py.item initial "process_pid")
                                  && G7b_py.eq (bk "agent_start") (G7b_py.item initial "process_start")
                                  && G7b_py.eq (bk "source")
                                       (`Assoc [ ("id", `String current); ("context_revision", e "context_revision") ])
                                  && G7b_py.eq (G7b_py.item (bk "target") "id") (t "id")
                                  && (t "context_revision" = `Null
                                     || G7b_py.eq (G7b_py.item (bk "target") "context_revision") (t "context_revision"))
                              | Some _ | None -> false
                            in
                            if not binding_ok then Error (conflict "Switch binding changed")
                            else
                              let* listed = E.host (G7b_host.op "list" []) in
                              guard @@ fun () ->
                              let latest = W.session_action_entry (E.describe listed) source in
                              let latest_raw =
                                List.find_opt
                                  (fun item ->
                                    G7b_py.is_dict item
                                    && G7b_py.eq (G7b_py.get_or_null item "name") (e "id")
                                    && G7b_py.eq (G7b_py.get_or_null item "created") (e "created"))
                                  (G7b_py.list_items listed)
                              in
                              let unchanged =
                                match (latest_raw, latest) with
                                | Some lr, Some latest ->
                                    G7b_py.eq (meta_rev lr) (e "context_revision")
                                    && account_or_default lr = current
                                    && W.native_switch_available (e "agent") lr
                                    && eligible_foreground latest
                                    && G7b_py.eq
                                         (Option.value
                                            (W.switch_conversation (`Assoc [ ("mesh", `List [ latest ]) ]) source)
                                            ~default:`Null)
                                         (e "conversation")
                                | Some lr, None ->
                                    ignore
                                      (G7b_py.eq (meta_rev lr) (e "context_revision")
                                      && account_or_default lr = current
                                      && W.native_switch_available (e "agent") lr);
                                    false
                                | None, _ -> false
                              in
                              if Option.fold ~none:false ~some:(fun entry -> not (status_matches entry)) latest then
                                foreground_unavailable ()
                              else if not unchanged then Error (conflict "Session changed before switch request")
                              else
                                let binding =
                                  match binding with
                                  | Some (`Assoc l) ->
                                      `Assoc (List.filter (fun (k, _) -> k <> "initiator") l @ [ ("initiator", `String "operator") ]
                                             @ (if interrupt then [ ("interrupt", `Bool true) ] else []))
                                  | Some other -> other
                                  | None -> `Null
                                in
                                let refused m = Error (conflict m) in
                                let* created =
                                  E.create ~source choice ~current_account:(Some current) ~conversation:None
                                    ~switch_binding:(Some binding) ~unique_active_switch:true
                                in
                                match created with
                                | Error m -> refused m
                                | Ok item -> (
                                    let id = str_of (G7b_py.item item "id") in
                                    let* claimed = E.claim id ~tab_nonce:(E.new_token ()) ~claim_nonce:None in
                                    match claimed with
                                    | Error m -> refused m
                                    | Ok None -> Error (Crash "TypeError: 'NoneType' object is not subscriptable")
                                    | Ok (Some c) -> (
                                        let* approved = E.decide_claimed id c in
                                        match approved with
                                        | Error m -> refused m
                                        | Ok approved ->
                                            E.schedule id;
                                            guard @@ fun () ->
                                            json_reply ~status:202 ~no_store:true
                                              (`Assoc [ ("request", reply_of approved) ]))))
                    | Some _ | None -> Error (conflict "Foreground conversation unavailable or busy")))
            | Some _ | None -> Error (conflict "Session or account changed"))
end
