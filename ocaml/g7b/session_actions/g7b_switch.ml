(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t
type accounts_failure = { message : string; code : string option; candidates : json list option }

let accounts_error (f : accounts_failure) = Accounts_unavailable { message = f.message; code = f.code }

module type ENV = sig
  include G7b_host.HOST

  type context

  val context_json : context -> json
  val with_conversation : context -> json -> context

  type lease

  val log : string -> unit
  val platform : string
  val native_profile_mode : unit -> bool
  val describe : json -> json
  val is_dir : string -> bool
  val allows_cwd : string -> bool
  val agent_enabled : string -> bool
  val stored_options : string -> string list G7b_error.r
  val agent_type : string -> string G7b_error.r
  val effective_launch : string -> string list -> string list G7b_error.r
  val resumable : string -> bool
  val settings_available : known_agent:string -> bool
  val configuration_conversation_required : known_agent:string -> bool
  val profile_policy : known_agent:string -> G7b_launch.profile_policy option
  val profile_policies : unit -> (string * G7b_launch.profile_policy) list
  val new_uuid : unit -> string
  val client_policy : known_agent:string -> G7b_launch.client_policy
  val choose_session : known_agent:string -> new_uuid:(unit -> string) -> string list ->
    string list * (string * string * string) option
  val new_session : G7b_launch.start -> string G7b_error.r
  val restart_profile_context : source:json -> account:string option -> known_agent:string -> context option G7b_error.r
  val conversation_found_in_root : root:json -> kind:string -> sid:json -> bool G7b_error.r
  val resume_argv : ?strict:bool -> json -> context option -> string list G7b_error.r
  val settings_process_binding : source:json -> json -> json G7b_error.r
  val settings_program : mode:string -> agent:string -> argv:json -> (string * json) list -> json G7b_error.r
  val conversation_found : kind:string -> sid:json -> account:string option -> bool G7b_error.r

  val replace_session :
    ?phase:G7b_launch.Phase.t ->
    ?switch:context G7b_relaunch.switch ->
    ?settings_guard:(unit -> unit G7b_error.r) ->
    ?settings_binding:json ->
    old_name:string ->
    old_created:json ->
    base:string ->
    cwd:string ->
    command:string ->
    agent:string option ->
    known_agent:string ->
    account:string option ->
    source:json ->
    unit ->
    string G7b_error.r

  val forget_live : string -> json -> unit G7b_error.r
  val confirm_operator_restart : source:json -> previous:json -> unit G7b_error.r
  val declared_accounts : unit -> unit G7b_error.r
  val accounts_projection : unit -> json list
  val account_label : string -> string -> string
  val accounts_file_state : unit -> string
  val accounts_file : string
  val account_environment : string option -> string -> json G7b_error.r

  val switch_profile_context :
    account:json -> kind:string -> revision:json -> ?observed:json -> ?source:json -> unit -> context G7b_error.r

  val validate_switch_binding : json -> source:json -> from_account:json -> account:json -> json option
  val native_switch_has_conversation : kind:string -> sid:json -> context -> bool G7b_error.r
  val carry_env : string -> (string * json) list
  val work_command : string -> string option
  val helper_snapshot : ?max_bytes:int -> string option -> (json, accounts_failure) result G7b_error.r

  val accounts_program :
    ?program:json ->
    ?timeout:float ->
    ?env:json ->
    ?request:json ->
    string list ->
    (json, accounts_failure) result G7b_error.r

  val legacy_switch_begin : item:json -> raw:json -> lease G7b_error.r
  val legacy_phase : lease -> G7b_launch.Phase.t
  val legacy_switch_end : lease -> completed:bool -> unit G7b_error.r
  val profile_environ : context -> string -> json
  val opencode_profiles_idle : json list -> bool G7b_error.r
  val opencode_resolved : json -> (json * json) G7b_error.r
  val opencode_version : json -> json -> json G7b_error.r
  val with_transfer_storage : (string * string * string -> 'a G7b_error.r) -> 'a G7b_error.r option
  val home : string
  val work_child_env : unit -> json
  val conf_dir : string
end

(* ---- pure parts ---- *)

let all_chars p s = String.for_all p s
let fullmatch_id s = String.length s >= 1 && String.length s <= 32 && all_chars (fun c -> (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c = '-') s
let hex64 s = String.length s = 64 && all_chars (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) s

let session_account raw =
  match G7b_py.get_or_null (G7b_py.meta raw) "account" with `String a when fullmatch_id a -> Some a | _ -> None

let accounts_digest = function `String s -> hex64 s | _ -> false

(* [str.isprintable] *)
let is_printable = G7b_pystr.is_printable

let ulen s =
  let rec go i n = if i >= String.length s then n else go (i + Uchar.utf_decode_length (String.get_utf_8_uchar s i)) (n + 1) in
  go 0 0

let guessed_source = function
  | `String ("cwd_unique" | "history_cwd") -> true
  | `String s -> String.length s >= 7 && String.sub s 0 7 = "unique_"
  | _ -> false

let shown_accounts accounts =
  String.concat ", "
    (List.filter_map
       (fun a ->
         match a with
         | `Assoc _ -> (
             match (G7b_py.get_or_null a "id", G7b_py.get_or_null a "label") with
             | `String i, `String l -> Some (Printf.sprintf "%s (%s)" i l)
             | _ -> None)
         | _ -> None)
       accounts)

let dumps_string s =
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b '"';
  let n = String.length s in
  let rec go i =
    if i < n then (
      let u = String.get_utf_8_uchar s i in
      let c = Uchar.to_int (Uchar.utf_decode_uchar u) in
      (match c with
      | 0x22 -> Buffer.add_string b "\\\""
      | 0x5c -> Buffer.add_string b "\\\\"
      | 0x0a -> Buffer.add_string b "\\n"
      | 0x0d -> Buffer.add_string b "\\r"
      | 0x09 -> Buffer.add_string b "\\t"
      | 0x08 -> Buffer.add_string b "\\b"
      | 0x0c -> Buffer.add_string b "\\f"
      | c when c < 0x20 || (c >= 0x7f && c <= 0xffff && c > 0x7e) -> Buffer.add_string b (Printf.sprintf "\\u%04x" c)
      | c when c > 0xffff ->
          let v = c - 0x10000 in
          Buffer.add_string b (Printf.sprintf "\\u%04x\\u%04x" (0xd800 lor (v lsr 10)) (0xdc00 lor (v land 0x3ff)))
      | c -> Buffer.add_char b (Char.chr c));
      go (i + Uchar.utf_decode_length u))
  in
  go 0;
  Buffer.add_char b '"';
  Buffer.contents b

let rec py_dumps (j : json) =
  match j with
  | `Null -> "null"
  | `Bool true -> "true"
  | `Bool false -> "false"
  | `String s -> dumps_string s
  | `Int _ | `Intlit _ | `Float _ -> G7b_py.to_str j
  | `List l -> "[" ^ String.concat ", " (List.map py_dumps l) ^ "]"
  | `Assoc l -> "{" ^ String.concat ", " (List.map (fun (k, v) -> dumps_string k ^ ": " ^ py_dumps v) l) ^ "}"

let switch_refusal code message =
  http Bad_request ~cls:Json_refusal
    ~text:(py_dumps (`Assoc [ ("error", `Assoc [ ("code", `String code); ("message", `String message) ]) ]))

let accounts_refused_text =
  "accounts.json is missing or refused on the runner; no alias is offered (details in the service log)."

let sha256 s = Digestif.SHA256.(to_hex (digest_string s))
let str_of j = match j with `String s -> s | _ -> raise (G7b_py.Crash "not a string")
let opt_str = function Some s -> `String s | None -> `Null

(* [os.path.isabs] *)
let is_abs s = String.length s > 0 && s.[0] = '/'

(* [Path(p).name] *)
let path_name p =
  match List.rev (List.filter (fun c -> c <> "" && c <> ".") (String.split_on_char '/' p)) with
  | last :: _ -> last
  | [] -> ""

let is_ses s =
  let n = String.length s in
  n >= 5 && n <= 100 && String.sub s 0 4 = "ses_"
  && all_chars (fun c -> (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) (String.sub s 4 (n - 4))

(* [type(v) is int] *)
let py_int = function `Int i -> Some i | `Intlit _ -> Some max_int | _ -> None

module Make (E : ENV) = struct
  let ( let+ ) r f = match r with Ok (Ok v) -> f v | Ok (Error af) -> Error (accounts_error af) | Error e -> Error e

  let account_member kind = match E.profile_policy ~known_agent:kind with
    | Some { mode = G7b_launch.Configuration_profile { folder_key; environment_key }; label; _ } ->
        Some (folder_key, environment_key, label)
    | Some _ | None -> None
  let member_label kind = match account_member kind with
    | Some (_, _, label) -> label
    | None -> raise (G7b_py.Crash ("KeyError " ^ kind))
  let receipt_profile kind = match E.profile_policy ~known_agent:kind with
    | Some { mode = G7b_launch.Receipt_profile; _ } -> true
    | Some _ | None -> false
  let prepared_profile kind = match E.profile_policy ~known_agent:kind with
    | Some { mode = G7b_launch.Prepared_profile _; _ } -> true
    | Some _ | None -> false
  let profile_backend kind = match E.profile_policy ~known_agent:kind with
    | Some policy -> policy.backend | None -> kind

  let native_switch_platform_qualified kind =
    E.platform = "linux" || (E.platform = "darwin" &&
      match E.profile_policy ~known_agent:kind with
      | Some { mode = (G7b_launch.Configuration_profile _ | Prepared_profile _); _ } -> true
      | Some _ | None -> false)

  let in_caps caps cap = match caps with `List l -> List.exists (G7b_py.eq (`String cap)) l | _ -> false
  let is_none_or_default a = a = `Null || G7b_py.eq a (`String "default")

  let native_switch_available kind raw =
    if not (G7b_py.is_dict raw && G7b_py.is_dict (G7b_py.get_or_null raw "meta")) then false
    else
      let meta = G7b_py.item raw "meta" and caps = G7b_py.get_or_null raw "pty_capabilities" in
      let account = G7b_py.get_or_null meta "account" in
      let bound =
        account = `Null
        || G7b_py.eq account (`String "default")
        || (match account with `String a -> fullmatch_id a | _ -> false)
           && accounts_digest (G7b_py.get_or_null meta "account_context_revision")
      in
      let supported =
        match kind with
        | `String k -> (match E.profile_policy ~known_agent:k with
            | Some { mode = G7b_launch.Configuration_profile _; _ } -> true
            | Some { mode = G7b_launch.Prepared_profile { relaunch_capability }; _ } ->
                not (is_none_or_default account) && G7b_py.is_list caps && in_caps caps relaunch_capability
            | Some { mode = G7b_launch.Receipt_profile; _ } ->
                E.platform = "linux" && not (is_none_or_default account)
            | None -> false)
        | _ -> false
      in
      let qualified = match kind with `String k -> native_switch_platform_qualified k | _ -> E.platform = "linux" in
      qualified && E.native_profile_mode () && supported && bound && G7b_py.is_list caps
      && in_caps caps "agent_relaunch_v1" && in_caps caps "agent_relaunch_bound_v1"

  let mesh described = G7b_py.list_items (G7b_py.item described "mesh")

  let find_entry described source =
    List.find_opt
      (fun e ->
        G7b_py.eq (G7b_py.item e "id") (G7b_py.item source "id")
        && G7b_py.eq (G7b_py.item e "created") (G7b_py.item source "created"))
      (mesh described)

  let switch_conversation described source =
    let entry = find_entry described source in
    let agent = match entry with Some e -> G7b_py.get_or_null e "agent" | None -> `Null in
    if
      (not (G7b_py.truthy agent))
      || (not (G7b_py.eq (G7b_py.get_or_null agent "type") (G7b_py.item source "agent")))
      || (not (G7b_py.truthy (G7b_py.get_or_null agent "session_id")))
      || guessed_source (G7b_py.get_or_null agent "identity_source")
    then None
    else Some (G7b_py.item agent "session_id")

  let session_action_entry described source =
    match find_entry described source with
    | None -> None
    | Some current ->
        let agent = G7b_py.get_or_null current "agent" in
        if G7b_py.truthy agent && G7b_py.eq (G7b_py.get_or_null agent "type") (G7b_py.item source "agent") then
          Some current
        else None

  let session_control_conversation source entry =
    match entry with
    | None -> None
    | Some _ when not (match G7b_py.item source "agent" with
        | `String known_agent -> E.settings_available ~known_agent | _ -> false) ->
        None
    | Some entry -> (
        let agent = G7b_py.item entry "agent" in
        if guessed_source (G7b_py.get_or_null agent "identity_source") then None
        else
          let cwd = G7b_py.get_or_null entry "cwd" in
          if not (G7b_py.truthy cwd) then None
          else
            let cwd = match cwd with `String s -> s | _ -> raise (G7b_py.Crash "AttributeError isprintable") in
            if (not (is_printable cwd)) || (not (is_abs cwd)) || (not (E.is_dir cwd)) || not (E.allows_cwd cwd) then
              None
            else match G7b_py.get_or_null agent "session_id" with `Null -> None | sid -> Some sid)

  let session_control_entry source =
    let* listed = E.host (G7b_host.op "list" []) in
    guard @@ fun () -> Ok (session_action_entry (E.describe listed) source)

  let operator_restart_entry source entry =
    match (entry, session_control_conversation source entry) with
    | Some entry, Some conversation ->
        let agent = G7b_py.item entry "agent" in
        if
          G7b_py.eq conversation (G7b_py.item source "restart_conversation")
          && G7b_py.is_true (G7b_py.get_or_null agent "foreground")
          && G7b_py.eq (G7b_py.get_or_null agent "pid") (G7b_py.item source "agent_pid")
        then Ok entry
        else Error (conflict "The foreground conversation changed; nothing was stopped")
    | _ -> Error (conflict "An exact foreground conversation is required to restart")

  (* ---- the target account of a switch ---- *)

  let resolve_refusal (exc : accounts_failure) name kind unknown =
    E.log (Printf.sprintf "account name for a switch refused: %s: %s" (G7b_py.to_str (opt_str exc.code)) exc.message);
    match exc.code with
    | Some "account_ambiguous" ->
        switch_refusal "account_ambiguous"
          (Printf.sprintf
             "\xe2\x80\x9c%s\xe2\x80\x9d matches several accounts: %s. Name one by an id that is no other account's \
              label, or ask the operator to change a label."
             name
             (shown_accounts (Option.value exc.candidates ~default:[])))
    | Some "account_no_agent" -> (
        if prepared_profile kind || receipt_profile kind then unknown
        else
          let declared =
            List.find_opt (fun a -> G7b_py.eq (G7b_py.item a "id") (`String name)) (E.accounts_projection ())
          in
          match declared with
          | Some d ->
              let serves =
                String.concat ", "
                  (List.filter_map
                     (fun k -> if G7b_py.truthy (G7b_py.item d k) then Some (member_label k) else None)
                     (List.filter_map (fun (name, policy) -> match policy.G7b_launch.mode with
                       | Configuration_profile _ -> Some name | Prepared_profile _ | Receipt_profile -> None)
                       (E.profile_policies ())))
              in
              switch_refusal "account_no_agent"
                (Printf.sprintf "Account %s has no %s folder; it serves: %s." (G7b_py.to_str (G7b_py.item d "label"))
                   (member_label kind) serves)
          | None ->
              switch_refusal "account_no_agent" (Printf.sprintf "Account %s has no %s folder." name (member_label kind)))
    | Some "account_unknown" -> unknown
    | Some _ | None -> switch_refusal "accounts_refused" accounts_refused_text

  let default_account () = `Assoc ([ ("id", `String "default"); ("label", `String "Default account") ] @
    List.filter_map (fun (name, policy) -> match policy.G7b_launch.mode with
      | Configuration_profile _ -> Some (name, `Bool true)
      | Prepared_profile _ | Receipt_profile -> None) (E.profile_policies ()))

  let switch_target name kind =
    guard @@ fun () ->
    let shown =
      match name with
      | `String s when String.length s > 0 && ulen s <= 64 && is_printable s -> Some s
      | _ -> None
    in
    let offered =
      default_account ()
      :: List.filter_map
           (fun a ->
             if G7b_py.truthy (G7b_py.get_or_null a kind) then
               let label = `String (E.account_label (str_of (G7b_py.item a "id")) kind) in
               match a with
               | `Assoc l when List.mem_assoc "label" l ->
                   Some (`Assoc (List.map (fun (k, v) -> if k = "label" then (k, label) else (k, v)) l))
               | `Assoc l -> Some (`Assoc (l @ [ ("label", label) ]))
               | _ -> raise (G7b_py.Crash "TypeError mapping")
             else None)
           (E.accounts_projection ())
    in
    let backend = profile_backend kind in
    let offered, label =
      match E.profile_policy ~known_agent:kind with
      | Some { mode = G7b_launch.Receipt_profile; label; _ } -> List.tl offered, label
      | Some { label; _ } -> offered, label
      | None -> offered, member_label kind
    in
    let unknown =
      switch_refusal "account_unknown"
        (Printf.sprintf "No %s account \xe2\x80\x9c%s\xe2\x80\x9d is declared. Available: %s." label
           (match shown with Some s -> s | None -> "?")
           (shown_accounts offered))
    in
    match shown with
    | None -> Error unknown
    | Some _ when receipt_profile kind && G7b_py.eq name (`String "default") -> Error unknown
    | Some shown -> (
        let state = E.accounts_file_state () in
        if state <> "ok" then
          if G7b_py.eq name (`String "default") then Ok (default_account ())
          else if state = "refused" then Error (switch_refusal "accounts_refused" accounts_refused_text)
          else Error unknown
        else
          let* answer = E.accounts_program [ "resolve"; E.accounts_file; backend; shown ] in
          match answer with
          | Error exc -> Error (resolve_refusal exc shown kind unknown)
          | Ok answer ->
              let answer = G7b_py.get_or_null answer "account" in
              let id () = G7b_py.get_or_null answer "id" in
              if
                (not (G7b_py.is_dict answer))
                || (not (G7b_py.eq (G7b_py.get_or_null answer "backend") (`String backend)))
                || (match G7b_py.get_or_null answer "label" with `String _ -> false | _ -> true)
                || not
                     (G7b_py.eq (id ()) (`String "default")
                     ||
                     match id () with
                     | `String s -> fullmatch_id s
                     | `Int _ | `Intlit _ | `Float _ | `Bool _ | `Null -> fullmatch_id (G7b_py.to_str (id ()))
                     | `List _ | `Assoc _ -> false)
              then (
                E.log "accounts resolve answered an unexpected account for a switch";
                Error (switch_refusal "accounts_refused" accounts_refused_text))
              else Ok (`Assoc [ ("id", G7b_py.item answer "id"); ("label", G7b_py.item answer "label") ]))

  let find_raw listed source =
    List.find_opt
      (fun item ->
        G7b_py.eq (G7b_py.item item "name") (G7b_py.item source "id")
        && G7b_py.eq (G7b_py.item item "created") (G7b_py.item source "created"))
      (G7b_py.list_items listed)

  let operator_restart_source ~id ~created ~conversation ~pid =
    let* listed = E.host (G7b_host.op "list" []) in
    guard @@ fun () ->
    match find_raw listed (`Assoc [ ("id", id); ("created", created) ]) with
    | None -> Error (conflict "The session changed; nothing was stopped")
    | Some raw ->
        let kind = G7b_py.get_or_null (G7b_py.meta raw) "known_agent" in
        if
          not (List.mem kind [ `String "claude"; `String "codex" ])
          || not (G7b_relaunch.relaunches_bound_in_place raw)
          || G7b_py.eq pid (G7b_py.get_or_null raw "pid")
        then Error (conflict "This session cannot restart its agent in place")
        else
          let fields =
            [
              ("id", id); ("created", created); ("agent", kind); ("cwd", G7b_py.item raw "cwd");
              ("restart_conversation", conversation); ("agent_pid", pid);
            ]
          in
          let source = `Assoc fields in
          let* entry = operator_restart_entry source (session_action_entry (E.describe listed) source) in
          let* binding = E.settings_process_binding ~source:raw (G7b_py.item entry "agent") in
          Ok (`Assoc (fields @ [ ("agent_incarnation", G7b_py.item binding "agent_incarnation") ]))

  let switch_request source body =
    guard @@ fun () ->
    let kind_j = G7b_py.item source "agent" in
    let kind = match kind_j with `String k -> k | _ -> "" in
    let native = E.native_profile_mode () in
    if
      Option.is_none (match kind_j with `String k -> account_member k | _ -> None)
      && not (native && (prepared_profile kind || (receipt_profile kind && E.platform = "linux")))
    then Error (switch_refusal "agent_unsupported" "Account switching is unavailable for this agent.")
    else if native && not (native_switch_platform_qualified kind) then
      Error (switch_refusal "switch_not_qualified" "Native profile switching is not qualified")
    else
      let* () = E.declared_accounts () in
      let* target = switch_target (G7b_py.item body "account") kind in
      let* listed = E.host (G7b_host.op "list" []) in
      guard @@ fun () ->
      match find_raw listed source with
      | None -> Error (conflict "Requesting session replaced")
      | Some raw ->
          if native && not (native_switch_available kind_j raw) then
            Error (switch_refusal "switch_not_qualified" "This PTY host cannot bind the agent identity")
          else
            let current = match session_account raw with Some a -> a | None -> "default" in
            let target_id = G7b_py.item target "id" in
            if G7b_py.eq target_id (`String current) then
              Error
                (switch_refusal "account_same"
                   (Printf.sprintf "This session already runs under %s." (G7b_py.to_str (G7b_py.item target "label"))))
            else
              let described = E.describe listed in
              match switch_conversation described source with
              | None ->
                  Error
                    (switch_refusal "conversation_unknown"
                       "The exact conversation id is unknown; it cannot be resumed elsewhere.")
              | Some sid ->
                  let* binding, found =
                    if native then
                      let observed =
                        match
                          List.find_map
                            (fun e ->
                              if
                                G7b_py.eq (G7b_py.get_or_null e "id") (G7b_py.item source "id")
                                && G7b_py.eq (G7b_py.get_or_null e "created") (G7b_py.item source "created")
                              then Some (G7b_py.get_or_null e "agent")
                              else None)
                            (mesh described)
                        with
                        | Some a when G7b_py.truthy a -> a
                        | Some _ | None -> `Assoc []
                      in
                      let source_revision = G7b_py.get_or_null (G7b_py.meta raw) "account_context_revision" in
                      if current <> "default" && not (accounts_digest source_revision) then
                        Error (conflict "Account profile context unknown; nothing was stopped")
                      else
                        let* sc =
                          E.switch_profile_context ~account:(`String current) ~kind ~revision:source_revision ~observed
                            ~source:raw ()
                        in
                        let* tc = E.switch_profile_context ~account:target_id ~kind ~revision:`Null () in
                        guard @@ fun () ->
                        let scj = E.context_json sc and tcj = E.context_json tc in
                        let binding =
                          `Assoc
                            [
                              ("backend", kind_j); ("conversation", sid); ("agent_pid", G7b_py.item scj "process_pid");
                              ("agent_start", G7b_py.item scj "process_start");
                              ( "source",
                                `Assoc [ ("id", `String current); ("context_revision", G7b_py.item scj "context_revision") ]
                              );
                              ("target", `Assoc [ ("id", target_id); ("context_revision", G7b_py.item tcj "context_revision") ]);
                            ]
                        in
                        let* found = E.native_switch_has_conversation ~kind ~sid sc in
                        Ok (Some binding, found)
                    else
                      let folder = if current = "default" then None else Some current in
                      let* found = E.conversation_found ~kind ~sid ~account:folder in
                      Ok (None, found)
                  in
                  if not found then
                    Error
                      (switch_refusal "conversation_not_found" "The conversation is not in the current account's folder.")
                  else
                    let* () =
                      if native then Ok ()
                      else
                        let target_account = if G7b_py.eq target_id (`String "default") then None else Some (str_of target_id) in
                        match E.account_environment target_account kind with
                        | Ok _ -> Ok ()
                        | Error (Http { status = Bad_request; _ }) ->
                            Error
                              (switch_refusal "account_folder_refused"
                                 (Printf.sprintf "The folder of account %s is refused; see the service log."
                                    (G7b_py.to_str (G7b_py.item target "label"))))
                        | Error e -> Error e
                    in
                    Ok (`Assoc [ ("action", `String "switch_account"); ("account", target_id) ], current, binding)

  (* ---- OpenCode lineage and transfer ---- *)

  let opencode_checkpoint ?program request =
    let* r =
      E.accounts_program ?program ~request [ "opencode-checkpoint"; Filename.concat E.conf_dir "opencode-lineage" ]
    in
    match r with
    | Ok v -> Ok v
    | Error _ -> Error (Accounts_unavailable { message = "OpenCode lineage unavailable"; code = Some "transfer_uncertain" })

  let opencode_next_epoch ?program creation_receipt profile native_id =
    let terminal = sha256 creation_receipt in
    let proposed = sha256 (py_dumps (`List [ `String terminal; profile; native_id ])) in
    let* reply =
      opencode_checkpoint ?program
        (`Assoc
          [
            ("terminal", `String terminal); ("logical_id", `String proposed); ("profile", profile); ("native_id", native_id);
          ])
    in
    let invalid = Error (Accounts_unavailable { message = "Invalid OpenCode lineage epoch"; code = Some "transfer_uncertain" }) in
    match (G7b_py.get_or_null reply "logical_id", G7b_py.get_or_null reply "epoch") with
    | `String l, `Int e when hex64 l && e >= 1 && e < 1 lsl 30 -> Ok (l, e)
    | _ -> invalid

  let transfer_codes =
    [
      "transfer_invalid_input"; "profile-context-changed"; "opencode-profile-busy"; "transfer_pending"; "transfer_busy";
      "transfer_unsupported_state"; "transfer_unsupported_version";
    ]

  let carry_opencode_request request ~program ~env =
    let* answer = E.accounts_program ~program ~request ~env ~timeout:300. [ "carry-opencode"; E.accounts_file ] in
    match answer with
    | Error exc ->
        if not (List.mem (Option.value exc.code ~default:"\000") transfer_codes) then
          Error
            (Accounts_unavailable { message = "OpenCode transfer could not be confirmed"; code = Some "transfer_uncertain" })
        else Error (accounts_error exc)
    | Ok answer ->
        guard @@ fun () ->
        let lineage = G7b_py.get_or_null answer "lineage" in
        let expected =
          [
            ("logical_id", G7b_py.item request "logical_id"); ("epoch", G7b_py.item request "epoch");
            ("source_profile", G7b_py.item request "from_account"); ("target_profile", G7b_py.item request "to_account");
            ("parent_native_id", G7b_py.item request "conversation");
          ]
        in
        let invalid = Error (Accounts_unavailable { message = "Invalid OpenCode transfer receipt"; code = Some "transfer_uncertain" }) in
        if
          G7b_py.is_dict lineage
          && (match G7b_py.get_or_null lineage "epoch" with `Int _ | `Intlit _ -> true | _ -> false)
          && List.for_all (fun (k, v) -> G7b_py.eq (G7b_py.get_or_null lineage k) v) expected
        then
          match G7b_py.get_or_null lineage "native_id" with
          | `String n as native when is_ses n && not (G7b_py.eq native (G7b_py.item request "conversation")) -> Ok native
          | _ -> invalid
        else invalid

  let carry_fenced_opencode source origin target operation fence ~binary ~program ~home =
    guard @@ fun () ->
    let origin_j = E.context_json origin and target_j = E.context_json target in
    let* logical_id, epoch =
      match
        opencode_next_epoch ~program (str_of (G7b_py.item fence "creation_receipt")) (G7b_py.item origin_j "id")
          (G7b_py.item origin_j "conversation")
      with
      | Error (Accounts_unavailable _) ->
          Error
            (Accounts_unavailable
               { message = "OpenCode transfer lineage unavailable"; code = Some "opencode-transfer-preflight" })
      | other -> other
    in
    let* idle =
      E.opencode_profiles_idle
        [ G7b_py.item (G7b_py.item origin_j "roots") "data"; G7b_py.item (G7b_py.item target_j "roots") "data" ]
    in
    if not idle then
      Error (Accounts_unavailable { message = "An OpenCode profile may still be in use"; code = Some "opencode-profile-busy" })
    else
      let transfer (receipts, source_runtime, target_runtime) =
        guard @@ fun () ->
        let request =
          `Assoc
            [
              ("binary", binary); ("home", `String home); ("workspace", G7b_py.item source "cwd");
              ("source_runtime", `String source_runtime); ("target_runtime", `String target_runtime);
              ("conversation", G7b_py.item origin_j "conversation"); ("from_account", G7b_py.item origin_j "id");
              ("to_account", G7b_py.item target_j "id"); ("source_revision", G7b_py.item origin_j "context_revision");
              ("target_revision", G7b_py.item target_j "context_revision"); ("logical_id", `String logical_id);
              ("epoch", `Int epoch); ("receipt_directory", `String receipts); ("operation_id", `String (sha256 operation));
            ]
        in
        let* native_id = carry_opencode_request request ~program ~env:(E.work_child_env ()) in
        Ok (request, native_id)
      in
      match E.with_transfer_storage transfer with
      | Some outcome -> outcome
      | None ->
          Error
            (Accounts_unavailable
               { message = "OpenCode transfer storage unavailable"; code = Some "opencode-transfer-preflight" })

  let first j = match j with `List (x :: _) -> x | _ -> raise (G7b_py.Crash "TypeError subscript")
  let half_gib = 512 * 1024 * 1024
  let path_of j = match j with `String s -> Some s | _ -> None

  let prepare_opencode_carry ~item ~raw source_context target_context =
    guard @@ fun () ->
    let* idle = E.opencode_profiles_idle [ G7b_py.item (G7b_py.item (E.context_json target_context) "roots") "data" ] in
    if not idle then Error (conflict "The target OpenCode profile is in use; nothing was stopped")
    else
      let unavailable = Error (conflict "OpenCode transfer capability unavailable; nothing was stopped") in
      let checked =
        let environ = E.profile_environ source_context "opencode" in
        let* executable, major = E.opencode_resolved environ in
        if (not (G7b_py.eq major (`Int 2))) || not (G7b_py.truthy executable) then Ok None
        else
          let+ binary = E.helper_snapshot ~max_bytes:half_gib (path_of executable) in
          let+ helper = E.helper_snapshot (E.work_command "mesh-platform") in
          guard @@ fun () ->
          let+ capability = E.accounts_program ~program:(first helper) [ "carry-capabilities"; "opencode" ] in
          let versions = G7b_py.get_or_null capability "opencode_versions" in
          let* version = E.opencode_version (first binary) environ in
          if
            (match G7b_py.get_or_null capability "version" with `Int 1 -> false | _ -> true)
            || (not (G7b_py.is_true (G7b_py.get_or_null capability "revision_bound")))
            || (not (G7b_py.is_list versions))
            || version = `Null
            || not (List.exists (G7b_py.eq version) (G7b_py.list_items versions))
          then Ok None
          else Ok (Some (binary, helper))
      in
      match checked with
      | Error (Accounts_unavailable _) | Ok None -> unavailable
      | Error e -> Error e
      | Ok (Some (binary, helper)) ->
          let carry fence =
            let changed message =
              Error (Accounts_unavailable { message; code = Some "profile-context-changed" })
            in
            (* [asyncio.gather] of both snapshots: both are taken; the first failure is the binary's. *)
            let b = E.helper_snapshot ~max_bytes:half_gib (path_of (first binary)) in
            let h = E.helper_snapshot (path_of (first helper)) in
            let unavailable = changed "OpenCode transfer executable unavailable" in
            match (b, h) with
            | Error e, _ -> Error e
            | Ok (Error _), _ -> unavailable
            | Ok (Ok _), Error e -> Error e
            | Ok (Ok _), Ok (Error _) -> unavailable
            | Ok (Ok b), Ok (Ok h) ->
                if not (G7b_py.eq b binary && G7b_py.eq h helper) then changed "OpenCode transfer executable changed"
                else
                  carry_fenced_opencode raw source_context target_context (str_of (G7b_py.item item "id")) fence
                    ~binary:(first binary) ~program:(first helper) ~home:E.home
          in
          Ok carry

  (* ---- an approved switch ---- *)

  let switch_session item raw conversation argv observed_agent =
    guard @@ fun () ->
    let kind = str_of (G7b_py.item (G7b_py.item item "source") "agent") in
    let account = session_account raw in
    let from_account = G7b_py.item item "from_account" in
    if not (G7b_py.eq (`String (Option.value account ~default:"default")) from_account) then
      Error (conflict "The session's account changed since the request")
    else
      let native = E.native_profile_mode () in
      if G7b_py.get item "switch_binding" <> None && not native then
        Error (conflict "Account profile context changed; nothing was stopped")
      else if native && not (native_switch_platform_qualified kind) then
        Error (conflict "Native profile switching is not qualified")
      else if receipt_profile kind && not (native_switch_available (`String kind) raw) then
        Error (conflict "OpenCode account switching requires a bound native terminal")
      else
        let* pi_helper =
          if not (prepared_profile kind) then Ok None
          else if not (native_switch_available (`String kind) raw) then
            Error (conflict "Pi account switching requires a bound native terminal")
          else
            let refused = Error (conflict "Pi transfer capability unavailable; nothing was stopped") in
            let* snap = E.helper_snapshot (E.work_command "mesh-platform") in
            match snap with
            | Error _ -> refused
            | Ok helper -> (
                let* cap = E.accounts_program ~program:(first helper) [ "carry-capabilities"; profile_backend kind ] in
                match cap with
                | Error _ -> refused
                | Ok cap ->
                    if G7b_py.eq cap (`Assoc [ ("version", `Int 1); ("revision_bound", `Bool true) ]) then Ok (Some helper)
                    else refused)
        in
        let* legacy_helper =
          if native then Ok None
          else
            let refused = Error (conflict "Account carry safety capability unavailable; nothing was stopped") in
            let* snap = E.helper_snapshot (E.work_command "mesh-platform") in
            match snap with
            | Error _ -> refused
            | Ok helper -> (
                let* cap = E.accounts_program ~program:(first helper) [ "carry-capabilities" ] in
                match cap with
                | Error _ -> refused
                | Ok (`Assoc l as cap) ->
                    let keys = List.sort_uniq compare (List.map fst l) in
                    if
                      keys <> [ "legacy_only"; "version" ]
                      || (match G7b_py.get_or_null cap "version" with `Int 1 -> false | _ -> true)
                      || not (G7b_py.is_true (G7b_py.get_or_null cap "legacy_only"))
                    then refused
                    else Ok (Some helper)
                | Ok _ -> refused)
        in
        let* contexts =
          if not native then Ok None
          else
            match
              E.validate_switch_binding (G7b_py.get_or_null item "switch_binding") ~source:(G7b_py.item item "source")
                ~from_account ~account:(G7b_py.item item "account")
            with
            | None -> Error (conflict "Native account switch request has no valid binding")
            | Some binding ->
                if not (G7b_py.eq conversation (G7b_py.item binding "conversation")) then
                  Error (conflict "Conversation changed since the request; nothing was stopped")
                else
                  let* sc =
                    E.switch_profile_context ~account:from_account ~kind
                      ~revision:(G7b_py.item (G7b_py.item binding "source") "context_revision")
                      ~observed:(match observed_agent with Some a when G7b_py.truthy a -> a | Some _ | None -> `Assoc [])
                      ~source:raw ()
                  in
                  guard @@ fun () ->
                  let scj = E.context_json sc in
                  if
                    not
                      (G7b_py.eq (G7b_py.item scj "process_pid") (G7b_py.item binding "agent_pid")
                      && G7b_py.eq (G7b_py.item scj "process_start") (G7b_py.item binding "agent_start"))
                  then Error (conflict "Foreground agent changed since the request; nothing was stopped")
                  else
                    let sc = E.with_conversation sc (G7b_py.item binding "conversation") in
                    let* tc =
                      E.switch_profile_context ~account:(G7b_py.item item "account") ~kind
                        ~revision:(G7b_py.item (G7b_py.item binding "target") "context_revision") ()
                    in
                    let* found = E.native_switch_has_conversation ~kind ~sid:conversation sc in
                    if not found then Error (conflict "The conversation is not in the current account's folder")
                    else Ok (Some (binding, sc, tc))
        in
        let carried = ref [] in
        let lease_ref = ref None in
        let carry () =
          let phase = Option.map E.legacy_phase !lease_ref in
          let* () = G7b_launch.check_active phase in
          let helper = match pi_helper with Some h -> Some h | None -> legacy_helper in
          let* () =
            match helper with
            | None -> Ok ()
            | Some h -> (
                let* snap = E.helper_snapshot (path_of (first h)) in
                match snap with
                | Ok s when G7b_py.eq s h -> Ok ()
                | Ok _ ->
                    Error (Accounts_unavailable { message = "account carry helper changed"; code = Some "profile-context-changed" })
                | Error f -> Error (accounts_error f))
          in
          guard @@ fun () ->
          let revisions =
            match contexts with
            | Some (_, sc, tc) ->
                [ str_of (G7b_py.item (E.context_json sc) "context_revision"); str_of (G7b_py.item (E.context_json tc) "context_revision") ]
            | None -> [ "--legacy-only" ]
          in
          let environ = E.carry_env kind in
          let environ =
            match contexts with
            | Some (_, sc, tc) -> (
                match List.find_opt (fun c -> G7b_py.eq (G7b_py.item (E.context_json c) "id") (`String "default")) [ sc; tc ] with
                | Some c -> (
                    let unset = match G7b_py.get_or_null (E.context_json c) "unset" with `List keys -> keys | _ -> [] in
                    let environ = List.filter (fun (key, _) -> not (List.mem (`String key) unset)) environ in
                    match G7b_py.item (E.context_json c) "env" with
                    | `Assoc l ->
                        List.fold_left
                          (fun acc (k, v) ->
                            if List.mem_assoc k acc then List.map (fun (k', v') -> if k' = k then (k, v) else (k', v')) acc
                            else acc @ [ (k, v) ])
                          environ l
                    | _ -> raise (G7b_py.Crash "TypeError update"))
                | None -> environ)
            | None -> environ
          in
          let* () = G7b_launch.check_active phase in
          let+ result =
            E.accounts_program ?program:(Option.map first helper) ~timeout:300. ~env:(`Assoc environ)
              ([ "carry"; E.accounts_file; kind; str_of conversation; str_of from_account; str_of (G7b_py.item item "account") ]
              @ revisions)
          in
          let summary = G7b_py.get_or_null result "carried" in
          match summary with
          | `Assoc l when (match G7b_py.get_or_null summary "replaced" with `Int n -> n >= 0 | `Intlit s -> s.[0] <> '-' | _ -> false) ->
              carried := l;
              Ok ()
          | _ -> Error (Accounts_unavailable { message = "Invalid carry result"; code = Some "carry_rollback_incomplete" })
        in
        let* native_carry =
          match (receipt_profile kind, contexts) with
          | true, Some (_, sc, tc) ->
              let* c = prepare_opencode_carry ~item ~raw sc tc in
              Ok (G7b_relaunch.Carry_fenced (fun fence -> c (G7b_relaunch.Fence.to_json fence)))
          | true, None ->
              Error (Crash "TypeError: 'NoneType' object is not subscriptable")
          | _ -> Ok (G7b_relaunch.Carry carry)
        in
        let account_id = G7b_py.item item "account" in
        let target = if G7b_py.eq account_id (`String "default") then None else Some (str_of account_id) in
        let* lease = if native then Ok None else Result.map Option.some (E.legacy_switch_begin ~item ~raw) in
        lease_ref := lease;
        let phase = Option.map E.legacy_phase lease in
        let switch =
          match contexts with
          | Some (binding, sc, tc) ->
              G7b_relaunch.Native
                {
                  target;
                  carry = native_carry;
                  source_context = sc;
                  target_context = tc;
                  request_id = str_of (G7b_py.item item "id");
                  interrupt = G7b_py.is_true (G7b_py.get_or_null binding "interrupt");
                  operator = G7b_py.eq (G7b_py.get_or_null binding "initiator") (`String "operator");
                }
          | None -> G7b_relaunch.Legacy { target; carry }
        in
        let call () =
          guard @@ fun () ->
          let name = str_of (G7b_py.item raw "name") and created = G7b_py.item raw "created" in
          E.replace_session ?phase ~switch ~old_name:name ~old_created:created ~base:name
            ~cwd:(str_of (G7b_py.item raw "cwd")) ~command:(G7b_py.shlex_join argv) ~agent:(Some kind) ~known_agent:kind
            ~account ~source:raw ()
        in
        (* Python's finally: an exception (a cancellation included) ends the lease as not completed, then propagates *)
        let call () =
          match call () with
          | r -> r
          | exception e ->
              let bt = Printexc.get_raw_backtrace () in
              Option.iter (fun lease -> ignore (E.legacy_switch_end lease ~completed:false)) lease;
              Printexc.raise_with_backtrace e bt
        in
        let outcome, completed =
          match call () with
          | Ok n -> (Ok n, true)
          | Error (Switch_undone u as e) ->
              let completed = (not u.target_copy_remains) && not u.target_copy_uncertain in
              let r =
                match guard (fun () -> E.forget_live (str_of (G7b_py.item raw "name")) (G7b_py.item raw "created")) with
                | Ok () -> Error e
                | Error e' -> Error e'
              in
              (r, completed)
          | Error (Http _ as e) ->
              let completed = match phase with Some p -> not (G7b_launch.Phase.effect_started p) | None -> false in
              (Error e, completed)
          | Error e -> (Error e, false)
        in
        let outcome =
          match lease with
          | None -> outcome
          | Some lease -> ( match E.legacy_switch_end lease ~completed with Ok () -> outcome | Error e -> Error e)
        in
        let* name = outcome in
        let* () = E.forget_live (str_of (G7b_py.item raw "name")) (G7b_py.item raw "created") in
        let copies = match List.assoc_opt "recovery_copies" !carried with Some v -> v | None -> `Int 0 in
        Ok
          (`Assoc
            ([ ("id", `String name); ("account", account_id) ]
            @
            if G7b_py.truthy copies then
              [
                ( "notice",
                  `String
                    "An older target copy was retained for recovery. It may receive late writes; review it before cleanup." );
              ]
            else []))

  (* ---- approved creation ---- *)

  type create_mode =
    | Command of string
    | Preset of { agent : string; account : string option; effort : string option; prompt : string list }

  let create_field item key =
    match G7b_py.get_or_null item key with `String s -> Some s | _ -> None

  let create_folder cwd =
    if Filename.is_relative cwd then Error (bad_request "Working directory must be an absolute path")
    else if not (E.is_dir cwd) then Error (conflict "Working directory is missing or inaccessible")
    else if not (E.allows_cwd cwd) then Error (forbidden G7b_launch.outside_workspace_roots)
    else Ok ()

  let create_account agent = function
    | None | Some "default" -> Ok None
    | Some account ->
        let* () = E.declared_accounts () in
        if
          List.exists
            (fun row ->
              G7b_py.get_or_null row "id" = `String account
              && G7b_py.get_or_null row agent = `Bool true)
            (E.accounts_projection ())
        then Ok (Some account)
        else Error (bad_request (Printf.sprintf "Account %s is unavailable for %s" account agent))

  let create_effort agent = function
    | None -> Ok None
    | Some effort ->
        if not (List.mem agent [ "claude"; "codex"; "copilot"; "pi" ]) then
          Error (bad_request (Printf.sprintf "Reasoning effort is unsupported for %s" agent))
        else if List.mem effort Mesh_agent_settings.efforts then Ok (Some effort)
        else Error (bad_request "Unsupported reasoning effort")

  let create_prompt agent = function
    | None -> Ok []
    | Some prompt ->
        let positional words =
          if List.mem prompt words then Error (bad_request "Initial prompt is ambiguous with a CLI command")
          else Ok [ "--"; prompt ]
        in
        match agent with
        | "claude" ->
            positional
              [
                "accept-program"; "agents"; "attach"; "auth"; "auto-mode"; "daemon"; "doctor"; "gateway";
                "help"; "import"; "install"; "kill"; "logs"; "mcp"; "plugin"; "plugins"; "purge"; "respawn"; "rm";
                "setup-token"; "stop"; "ultrareview"; "update"; "upgrade";
              ]
        | "codex" -> positional [ "-" ]
        | "vibe" -> positional [ "mcp"; "config"; "help" ]
        | "gemini" -> Ok [ "--prompt-interactive=" ^ prompt ]
        | "copilot" -> Ok [ "--interactive=" ^ prompt ]
        | "opencode" -> Ok [ "--prompt=" ^ prompt ]
        | _ -> Error (bad_request (Printf.sprintf "Initial prompts are unsupported for %s" agent))

  let create_mode item preset =
    let account = create_field item "account" in
    let effort = create_field item "effort" in
    let prompt = create_field item "initial_prompt" in
    match create_field item "command" with
    | Some command ->
        if
          (account <> None && account <> Some "default")
          || effort <> None || prompt <> None || create_field item "model" <> None
        then Error (bad_request "A custom command cannot select a backend account, model, effort or initial prompt")
        else if String.length command > (if E.platform = "linux" then 4000 else 1000) then
          (* The host types commands into the configured shell. Allow room for
             the line terminator under the Linux and macOS canonical TTY limits. *)
          Error (bad_request "The custom command is too long for the terminal")
        else Ok (Command command)
    | None ->
        let* agent = E.agent_type preset in
        let* account = create_account agent account in
        let* effort = create_effort agent effort in
        let* prompt = create_prompt agent prompt in
        Ok (Preset { agent; account; effort; prompt })

  let validate_create item =
    if
      not
        (List.exists
           (fun name -> G7b_py.get_or_null item name <> `Null)
           [ "cwd"; "command"; "account"; "effort"; "initial_prompt" ])
    then Ok ()
    else
      let* () = match create_field item "cwd" with Some cwd -> create_folder cwd | None -> Ok () in
      match G7b_py.get_or_null item "preset" with
      | `String preset when preset <> "codex-yolo" && E.agent_enabled preset ->
          Result.map ignore (create_mode item preset)
      | _ -> Error (bad_request "Unknown or disabled agent preset")

  let launch_option_groups agent args =
    match Launch_agent.Resumable.of_string agent with
    | None -> Error (bad_request "Agent launch options are unavailable")
    | Some kind -> (
        match Launch_grammar.settings_option_groups kind ~saved:false args with
        | groups, [] -> Ok groups
        | _ -> Error (bad_request "Unread launch options prevent applying the selected settings"))

  let validate_prompt_options agent args =
    let* groups = launch_option_groups agent args in
    let forbidden =
      [
        "--prompt"; "--prompt-file"; "--prompt-interactive"; "--interactive"; "--print"; "-p"; "-i";
        "--help"; "-h"; "--version"; "-v"; "--background"; "--bg"; "--desktop"; "--acp";
        "--experimental-acp"; "--list-extensions"; "--list-models"; "--list-sessions"; "--delete-session";
      ]
      |> List.filter (fun flag -> agent <> "codex" || not (List.mem flag [ "-p"; "-i" ]))
    in
    if
      List.exists
        (function
          | [] -> false
          | flag :: _ ->
              not (String.starts_with ~prefix:"-" flag) || flag = "-"
              || List.mem (Launch_text.before_equals flag) forbidden
              || (agent = "vibe" && Launch_grammar.vibe_one_shot flag))
        groups
    then Error (bad_request "Launch options already supply a prompt or select a non-interactive launch")
    else Ok ()

  let launch_argv agent ~explicit_cwd ~effort ~prompt ~model = function
    | [] -> Error (conflict "Agent launch command is unavailable")
    | program :: args ->
        let* args =
          if agent <> "codex" || not explicit_cwd then Ok args
          else
            let* groups = launch_option_groups agent args in
            Ok
              (List.concat
                 (List.filter
                    (function
                      | flag :: _ ->
                          Launch_text.before_equals flag <> "--cd" && not (String.starts_with ~prefix:"-C" flag)
                      | [] -> false)
                    groups))
        in
        let argv = program :: args in
        let* () = if prompt = [] then Ok () else validate_prompt_options agent args in
        match (effort, Mesh_agent_settings.backend agent) with
        | None, _ -> Ok (G7b_session_actions.model_argv argv model)
        | Some effort, Some backend ->
            let* groups = launch_option_groups agent args in
            Result.map
              (fun args -> program :: args)
              (Result.map_error bad_request (Mesh_agent_settings.apply backend ~model ~effort:(Some effort) groups))
        | Some effort, None when agent = "copilot" ->
            let* groups = launch_option_groups agent args in
            let groups =
              List.filter
                (function flag :: _ -> Launch_text.before_equals flag <> "--reasoning-effort" | [] -> false)
                groups
            in
            let argv = G7b_session_actions.model_argv (program :: List.concat groups) model in
            Ok (argv @ [ "--reasoning-effort"; effort ])
        | Some effort, None ->
            (* Pi's interactive parser takes the last --thinking value. *)
            let argv = G7b_session_actions.model_argv argv model in
            Ok (argv @ [ "--thinking"; effort ])

  let execute_create item ~cwd ~explicit_cwd ~create_nonce =
    let preset = str_of (G7b_py.item item "preset") in
    if not (E.agent_enabled preset) then
      Error (conflict (Printf.sprintf "Agent %s is disabled in the configuration" preset))
    else
      let* _ = E.stored_options preset in
      let* mode = create_mode item preset in
      let base =
        match G7b_py.item item "name" with
        | n when G7b_py.truthy n -> str_of n
        | _ -> Printf.sprintf "%s-%s" (path_name cwd) (match mode with Command _ -> "cmd" | Preset _ -> preset)
      in
      let start = { (G7b_launch.start ~base ~cwd) with nonce = create_nonce } in
      match G7b_py.get_or_null item "_approved_options" with
      | `List options when List.for_all (function `String _ -> true | _ -> false) options ->
          let* start =
            match mode with
            | Command command -> Ok { start with command = Some command }
            | Preset { agent; account; effort; prompt } ->
                let* argv = E.effective_launch preset (List.map str_of options) in
                let* argv = launch_argv agent ~explicit_cwd ~effort ~prompt ~model:(create_field item "model") argv in
                let argv, conversation = E.choose_session ~known_agent:agent ~new_uuid:E.new_uuid argv in
                Ok
                  {
                    start with
                    command = Some (G7b_py.shlex_join argv);
                    agent = (if E.resumable agent then Some agent else None);
                    known_agent = Some agent;
                    conversation;
                    account;
                    fresh = (E.client_policy ~known_agent:agent).fresh_on_new_session;
                    startup_arguments = prompt;
                  }
          in
          let* name = E.new_session start in
          Ok (`Assoc [ ("id", `String name) ])
      | _ -> Error (conflict "Approved launch options unavailable; request approval again")

  (* ---- the action ---- *)

  let execute item ~create_nonce =
    guard @@ fun () ->
    let source = G7b_py.item item "source" in
    let* listed = E.host (G7b_host.op "list" []) in
    guard @@ fun () ->
    match find_raw listed source with
    | None -> Error (conflict "Requesting session replaced")
    | Some raw -> (
        let action = G7b_py.item item "action" in
        let settings_requested = G7b_py.eq action (`String "settings") in
        let operator_restart =
          G7b_py.eq action (`String "restart") && G7b_py.get_or_null source "restart_conversation" <> `Null
        in
        let described = lazy (E.describe listed) in
        let source_cwd () = str_of (G7b_py.item raw "cwd") in
        let is_create = action = `String "create" in
        let explicit_cwd = if is_create then create_field item "cwd" else None in
        let cwd = lazy (match explicit_cwd with Some cwd -> cwd | None -> source_cwd ()) in
        let* () =
          if settings_requested then Ok ()
          else
            match explicit_cwd with
            | Some cwd -> create_folder cwd
            | None ->
                let cwd = Lazy.force cwd in
                if not (E.is_dir cwd) then Error (conflict "Session folder not found")
                else if not (E.allows_cwd cwd) then Error (forbidden G7b_launch.outside_workspace_roots)
                else Ok ()
        in
        if is_create then execute_create item ~cwd:(Lazy.force cwd) ~explicit_cwd:(Option.is_some explicit_cwd) ~create_nonce
        else
          let described = Lazy.force described in
          match session_action_entry described source with
          | None -> Error (conflict "Agent to resume unavailable")
          | Some entry -> (
              let agent = G7b_py.item entry "agent" in
              let* () =
                if operator_restart then Result.map ignore (operator_restart_entry source (Some entry)) else Ok ()
              in
              let account = session_account raw in
              let kind = str_of (G7b_py.item source "agent") in
              let* context = E.restart_profile_context ~source:raw ~account ~known_agent:kind in
              guard @@ fun () ->
              let* () =
                match context with
                | Some c when not (G7b_py.eq action (`String "switch_account")) ->
                    let sid = G7b_py.get_or_null agent "session_id" in
                    if E.configuration_conversation_required ~known_agent:kind then
                      let refused = Error (conflict "Bound account conversation unavailable; restore refused") in
                      if not (G7b_py.truthy sid) then refused
                      else
                        let* found =
                          E.conversation_found_in_root
                            ~root:(G7b_py.item (G7b_py.item (E.context_json c) "roots") "config")
                            ~kind ~sid
                        in
                        if found then Ok () else refused
                    else Ok ()
                | None when operator_restart ->
                    let sid = G7b_py.item source "restart_conversation" in
                    let* found = E.conversation_found ~kind ~sid ~account in
                    if found then Ok ()
                    else Error (conflict "The conversation is unavailable in the current account; nothing was stopped")
                | Some _ | None -> Ok ()
              in
              let resume_agent =
                match (G7b_py.get_or_null (G7b_py.meta raw) "startup_arguments_digest",
                       G7b_py.get_or_null agent "argv", agent) with
                | `String proof, `List args, `Assoc fields
                  when List.for_all (function `String _ -> true | _ -> false) args ->
                    let argv = List.map str_of args |> Startup_arguments.strip proof in
                    `Assoc (("argv", `List (List.map (fun arg -> `String arg) argv)) :: List.remove_assoc "argv" fields)
                | _ -> agent
              in
              let* argv = E.resume_argv ~strict:operator_restart resume_agent context in
              guard @@ fun () ->
              let* cwd, argv, settings_guard, settings_binding =
                if operator_restart then
                  let cwd = G7b_py.item entry "cwd" in
                  let restart_guard () =
                    let* current = session_control_entry source in
                    let* current = operator_restart_entry source current in
                    let current_agent = G7b_py.item current "agent" in
                    if
                      G7b_py.eq (G7b_py.item current "cwd") cwd
                      && G7b_py.eq (G7b_py.get_or_null current_agent "argv") (G7b_py.get_or_null agent "argv")
                    then Ok ()
                    else Error (conflict "The agent's launch context changed; nothing was stopped")
                  in
                  let* binding = E.settings_process_binding ~source:raw agent in
                  if G7b_py.eq (G7b_py.item binding "agent_incarnation") (G7b_py.item source "agent_incarnation")
                  then Ok (str_of cwd, argv, Some restart_guard, Some binding)
                  else Error (conflict "The foreground conversation changed; nothing was stopped")
                else if settings_requested then
                  let wanted = G7b_py.item item "conversation" in
                  if
                    (not (G7b_py.truthy wanted))
                    || not
                         (G7b_py.eq
                            (Option.value (session_control_conversation source (Some entry)) ~default:`Null)
                            wanted)
                  then
                    Error (conflict "Requesting conversation or working directory is no longer available")
                  else
                    let cwd = G7b_py.item entry "cwd" in
                    let settings_guard () =
                      let* current = session_control_entry source in
                      guard @@ fun () ->
                      let changed =
                        (not (G7b_py.eq (Option.value (session_control_conversation source current) ~default:`Null) wanted))
                        ||
                        match current with
                        | None -> raise (G7b_py.Crash "TypeError subscript")
                        | Some current ->
                            (not (G7b_py.eq (G7b_py.item current "cwd") cwd))
                            || List.exists
                                 (fun key ->
                                   not
                                     (G7b_py.eq
                                        (G7b_py.get_or_null (G7b_py.item current "agent") key)
                                        (G7b_py.get_or_null agent key)))
                                 [ "pid"; "argv" ]
                      in
                      if changed then Error (conflict "Requesting agent, conversation or working directory changed")
                      else Ok ()
                    in
                    if not (G7b_relaunch.relaunches_bound_in_place raw) then
                      Error (conflict "The PTY host cannot safely bind the agent process; nothing was stopped")
                    else
                      let* binding = E.settings_process_binding ~source:raw agent in
                      let* settings =
                        E.settings_program ~mode:"apply" ~agent:kind
                          ~argv:(`List (List.map (fun s -> `String s) argv))
                          [ ("model", G7b_py.item item "model"); ("effort", G7b_py.item item "effort") ]
                      in
                      guard @@ fun () ->
                      match G7b_py.get_or_null settings "argv" with
                      | `List (_ :: _ as l) when List.for_all (function `String _ -> true | _ -> false) l ->
                          Ok (str_of cwd, List.map str_of l, Some settings_guard, Some binding)
                      | _ -> Error (unavailable "Invalid session settings helper response")
                else
                  let model = match G7b_py.item item "model" with `Null -> None | m -> Some (str_of m) in
                  Ok (Lazy.force cwd, G7b_session_actions.model_argv argv model, None, None)
              in
              if G7b_py.eq action (`String "switch_account") then
                match switch_conversation described source with
                | None ->
                    Error (conflict "The exact conversation id is unknown; it cannot be resumed elsewhere")
                | Some _ ->
                    let* found =
                      if E.native_profile_mode () then Ok true
                      else E.conversation_found ~kind ~sid:(G7b_py.item agent "session_id") ~account:(session_account raw)
                    in
                    if not found then Error (conflict "The conversation is not in the current account's folder")
                    else switch_session item raw (G7b_py.item agent "session_id") argv (Some agent)
              else
                let name = str_of (G7b_py.item raw "name") and created = G7b_py.item raw "created" in
                let* id =
                  E.replace_session ?settings_guard ?settings_binding ~old_name:name ~old_created:created ~base:name ~cwd
                    ~command:(G7b_py.shlex_join argv) ~agent:(Some kind) ~known_agent:kind ~account ~source:raw ()
                in
                let* () = E.forget_live name created in
                let* () =
                  if operator_restart then E.confirm_operator_restart ~source ~previous:raw else Ok ()
                in
                Ok (`Assoc [ ("id", `String id) ])))
end
