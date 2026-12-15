(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type declaration = (module Client_intf.CLIENT)
type t = declaration list

let builtin_names = List.map Launch_agent.Agent.to_string Launch_agent.Agent.all
let valid_name text =
  let length = String.length text in
  length > 0 && length <= 32
  && (match text.[0] with 'a' .. 'z' -> true | _ -> false)
  && String.for_all (function 'a' .. 'z' | '0' .. '9' | '-' -> true | _ -> false) text

let valid_text_key text =
  String.length text > 0 && String.length text <= 128
  && String.for_all (function 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '.' | '-' | '_' -> true | _ -> false) text
let valid_notice_code text =
  let length = String.length text in
  length > 0 && length <= 64
  && (match text.[0] with 'a' .. 'z' -> true | _ -> false)
  && String.for_all (function 'a' .. 'z' | '0' .. '9' | '-' -> true | _ -> false) text
let recovery_text = function
  | Client_intf.No_recovery -> None
  | Raw_scrollback_on text | Fullscreen_mouse text -> Some text

let valid_manual_resume = function
  | None -> true
  | Some (Client_intf.Literal program :: _ as words) ->
      let word text = String.length text <= 4096 && String.is_valid_utf_8 text && not (String.contains text (Char.chr 0)) in
      program <> "" && List.length words <= 64
      && List.for_all (function
          | Client_intf.Literal text -> word text
          | Conversation -> true
          | Prefixed_conversation prefix -> prefix <> "" && word prefix) words
      && List.fold_left (fun count -> function
          | Client_intf.Literal _ -> count
          | Conversation | Prefixed_conversation _ -> count + 1) 0 words = 1
  | Some _ -> false

let create ?(required = builtin_names) declarations =
  let names = List.map (fun (module C : Client_intf.CLIENT) -> C.name) declarations in
  if List.length names <> List.length (List.sort_uniq String.compare names) then
    invalid_arg "Client_registry: duplicate client";
  if List.exists (fun name -> not (List.mem name names)) required then
    invalid_arg "Client_registry: incomplete client catalogue";
  List.iter
    (fun (module C : Client_intf.CLIENT) ->
      if not (valid_name C.name)
         || (List.mem C.name builtin_names && C.agent = None)
         || Option.fold ~none:false ~some:(fun agent -> C.name <> Launch_agent.Agent.to_string agent) C.agent
         || C.presets = []
         || List.exists (fun preset -> not (valid_name preset)) C.presets
      then invalid_arg "Client_registry: inconsistent client declaration";
      (match C.agent with
      | None -> ()
      | Some agent ->
          let expected = Launch_agent.Preset.all
            |> List.filter (fun preset -> Launch_agent.Agent.of_preset preset = agent)
            |> List.map Launch_agent.Preset.to_string |> List.sort String.compare in
          if List.sort String.compare C.presets <> expected then
            invalid_arg "Client_registry: incomplete builtin launch presets");
      Option.iter (fun (text : Client_intf.recovery_text) ->
        if not (List.for_all valid_text_key [text.menu; text.mobile; text.replaced; text.restored]) then
          invalid_arg "Client_registry: invalid terminal presentation text") (recovery_text C.Terminal.scroll_recovery);
      if not (valid_manual_resume C.Resume.manual_resume) then
        invalid_arg "Client_registry: invalid manual resume template";
      if List.exists (fun (code, key) -> not (valid_notice_code code && valid_text_key key)) C.Observation.notices then
        invalid_arg "Client_registry: invalid observation notice";
      let typed_notice = Client_signal.has_terminal C.Signal.policy in
      if C.Terminal.typed_notice <> typed_notice then
        invalid_arg "Client_registry: inconsistent signal fallback declaration";
      if (C.Activity.idle_support = Client_activity.Observable) <> (C.Activity.idle_refusal = None) then
        invalid_arg "Client_registry: inconsistent idle declaration";
      Option.iter (fun (policy : G7b_launch.profile_policy) ->
        let protocol = match policy.mode with
          | Configuration_profile _ -> G7b_launch.Direct
          | Prepared_profile _ -> G7b_launch.Prepared_resume
          | Receipt_profile -> G7b_launch.Receipt_report in
        if protocol <> C.Launch.policy.native_protocol then
          invalid_arg "Client_registry: inconsistent profile protocol") C.Account.profile_policy)
    declarations;
  let presets = List.concat_map (fun (module C : Client_intf.CLIENT) -> C.presets) declarations in
  if List.length presets <> List.length (List.sort_uniq String.compare presets) then
    invalid_arg "Client_registry: duplicate launch presets";
  let notices = List.concat_map (fun (module C : Client_intf.CLIENT) -> List.map fst C.Observation.notices) declarations in
  if List.length notices <> List.length (List.sort_uniq String.compare notices) then
    invalid_arg "Client_registry: duplicate observation notice";
  let kernels = List.concat_map (fun (module C : Client_intf.CLIENT) -> C.Host.kernel_names) declarations in
  if List.exists (fun name -> name = "" || String.contains name '\000') kernels
     || List.length kernels <> List.length (List.sort_uniq String.compare kernels) then
    invalid_arg "Client_registry: ambiguous host process names";
  declarations

let declarations t = t
let known t name =
  List.exists (fun (module C : Client_intf.CLIENT) -> C.name = name) t
let notice_message t ~code =
  List.find_map (fun (module C : Client_intf.CLIENT) -> List.assoc_opt code C.Observation.notices) t

let history_capability t ~name =
  List.find_map (fun (module C : Client_intf.CLIENT) ->
    if C.name = name then Some (C.Entry.capability Mesh_agentcap.History) else None) t

let manual_resume_argv t ~name ~sid =
  List.find_map (fun (module C : Client_intf.CLIENT) ->
    if C.name <> name then None else
    Option.bind C.Resume.manual_resume (fun template ->
      Client_command.of_argv (List.map (function
        | Client_intf.Literal text -> text
        | Conversation -> sid
        | Prefixed_conversation prefix -> prefix ^ sid) template))) t

let client_capabilities t =
  let text (t : Client_intf.recovery_text) = `Assoc [
    "menu", `String t.menu; "mobile", `String t.mobile;
    "replaced", `String t.replaced; "restored", `String t.restored ] in
  let clients = List.map (fun (module C : Client_intf.CLIENT) ->
    let idle = match C.Activity.idle_support with
      | Client_activity.Observable -> "observable" | Unreliable -> "unreliable" | Unavailable -> "unavailable" in
    let recovery = match C.Terminal.scroll_recovery with
      | Client_intf.No_recovery -> `Null
      | Raw_scrollback_on labels -> `Assoc ["operation", `String "raw-scrollback-on"; "text", text labels]
      | Fullscreen_mouse labels -> `Assoc ["operation", `String "fullscreen-mouse"; "text", text labels] in
    let manual_resume = match C.Resume.manual_resume with
      | None -> `Null
      | Some words -> `List (List.map (function
          | Client_intf.Literal text -> `Assoc ["literal", `String text]
          | Conversation -> `Assoc ["conversation", `Bool true]
          | Prefixed_conversation prefix -> `Assoc ["conversation_prefix", `String prefix]) words) in
    let profile_policy = match C.Account.profile_policy with
      | None -> `Null
      | Some policy -> `Assoc [
          "mode", `String (match policy.mode with
            | G7b_launch.Configuration_profile _ -> "configuration"
            | Prepared_profile _ -> "prepared"
            | Receipt_profile -> "receipt");
          "backend", `String policy.backend; "label", `String policy.label] in
    `Assoc ["name", `String C.name; "mailbox", `Assoc ["owner_panel", `Bool C.Entry.owner_mailbox]; "activity", `Assoc ["idle_support", `String idle];
      "terminal", `Assoc ["newline", `String (match C.Terminal.newline with Ordinary -> "ordinary" | Line_feed -> "line-feed");
        "scroll_recovery", recovery];
      "history", `Assoc ["support", `String (Mesh_agentcap.status_name (C.Entry.capability Mesh_agentcap.History));
        "manual_resume", manual_resume];
      "presets", `List (List.map (fun preset -> `String preset) C.presets);
      "account", `Assoc ["profile_policy", profile_policy; "managed_launch", `Bool C.Account.managed_launch];
      "observation", `Assoc ["notices", `List (List.map (fun (code, key) ->
        `Assoc ["code", `String code; "message_key", `String key]) C.Observation.notices)]]) t in
  `Assoc ["version", `Int 1; "clients", `List clients]

let policy t ~known_agent =
  match List.find_opt (fun (module C : Client_intf.CLIENT) -> C.name = known_agent) t with
  | Some (module C) -> C.Launch.policy
  | None -> G7b_launch.default_client_policy
let classify t round process =
  List.find_map (fun (module C : Client_intf.CLIENT) ->
    if C.Entry.matches round process then Some C.name else None) t
let find t agent = List.find (fun (module C : Client_intf.CLIENT) -> C.agent = Some agent) t
let named t name = List.find_opt (fun (module C : Client_intf.CLIENT) -> C.name = name) t
let host t : Mesh_pty_support.Mesh_pty_client_policy.t = {
  known = (fun name -> Option.is_some (named t name));
  matches = (fun ~requested ~comm ~argv -> match named t requested with
    | None -> false
    | Some (module Requested) ->
        match List.find_opt (fun (module C : Client_intf.CLIENT) -> List.mem comm C.Host.kernel_names) t with
        | Some (module Owner) -> Owner.name = Requested.name
        | None -> (match argv () with Some argv -> Requested.Host.argv_matches argv | None -> false));
  stop_requires_identity = (fun name -> match named t name with
    | Some (module C) -> C.Host.stop_requires_identity | None -> true);
  idle_input = (fun name -> match named t name with
    | Some (module C) -> C.Host.idle_input | None -> false);
}
let profile_policy t ~known_agent = match named t known_agent with
  | Some (module C) -> C.Account.profile_policy
  | None -> None
let profile_restart_refusal t ~known_agent ~native = match named t known_agent with
  | Some (module C) -> C.Account.restart_refusal ~native
  | None -> None
let profile_policies t = List.filter_map (fun (module C : Client_intf.CLIENT) ->
  Option.map (fun policy -> C.name, policy) C.Account.profile_policy) t
let settings_available t ~known_agent = match named t known_agent with
  | Some (module C) -> C.Settings.available
  | None -> false
let configuration_conversation_required t ~known_agent = match named t known_agent with
  | Some (module C) -> Option.is_some C.Conversation.configuration_layout
  | None -> false
let idle_refusal t ~known_agent = match named t known_agent with
  | Some (module C) -> C.Activity.idle_refusal
  | None -> Client_activity.Unsupported.idle_refusal
let looks_idle_json t ~wall ~known_agent agent = match named t known_agent with
  | Some (module C) -> C.Activity.looks_idle_json ~wall agent
  | None -> Ok false
let adoption_refusal t ~known_agent agent = match named t known_agent with
  | Some (module C) -> C.Resume.adoption_refusal agent
  | None -> None
let managed_launch_supported t ~known_agent = match named t known_agent with
  | Some (module C) -> C.Account.managed_launch
  | None -> false
let conversation_id_valid t ~known_agent sid = match named t known_agent with
  | Some (module C) -> C.Resume.valid_id sid
  | None -> false
let choose_session t ~known_agent ~new_uuid argv = match named t known_agent with
  | Some (module C) ->
      let argv, conversation = C.Launch.choose_session ~new_uuid argv in
      argv, Option.map (fun (sid, evidence) -> C.name, sid, evidence) conversation
  | None -> argv, None
let named_preset t preset = List.find_opt (fun (module C : Client_intf.CLIENT) -> List.mem preset C.presets) t
let managed_reference t ~preset reference = match named_preset t preset with
  | Some (module C) -> C.Account.managed_reference ~preset reference
  | None -> false
let preset t preset = find t (Launch_agent.Agent.of_preset preset)

type resume_runtime = Resume_runtime :
  (module Client_resume_runtime.S with type prepared = 'state) * Client_preparation.runtime * 'state -> resume_runtime
type preparation = {
  run : Client_preparation.runner;
  activate : Client_preparation.activator;
  resume : (string * string) list -> resume_runtime G7b_error.r;
  executable : Client_executable.operations;
  session_cleanup : nonce:string -> (unit -> unit) option;
}
type preparations = (string * preparation) list
let preparations t runtime =
  List.map (fun (module C : Client_intf.CLIENT) ->
      C.name, { run = C.Preparation.create runtime; activate = C.Preparation.activate runtime;
        executable = C.Executable.create runtime;
        session_cleanup = C.Preparation.session_cleanup runtime;
        resume = (fun environ -> Result.map
          (fun prepared -> Resume_runtime ((module C.Resume_runtime), runtime, prepared))
          (C.Resume_runtime.prepare runtime environ)) }) t
let preparation preparations name = Option.map (fun p -> p.run) (List.assoc_opt name preparations)
let activation preparations name = Option.map (fun p -> p.activate) (List.assoc_opt name preparations)
let resume_runtime preparations name = Option.map (fun p -> p.resume) (List.assoc_opt name preparations)
let executable preparations name = Option.map (fun p -> p.executable) (List.assoc_opt name preparations)
let session_cleanup preparations name ~nonce =
  Option.bind (List.assoc_opt name preparations) (fun p -> p.session_cleanup ~nonce)
let resume_command (Resume_runtime ((module Client), runtime, prepared)) ~command ~session_dir =
  Client.command runtime prepared ~command ~session_dir

type signal_instance = Signal :
  string * (module Client_delivery.S with type t = 'state) * 'state -> signal_instance
type signals = signal_instance list

type _ signal_request =
  | Send : Mesh_agent_wake.request -> Client_delivery.outcome signal_request
  | Target : Client_delivery.target_facts -> Client_delivery.enrichment signal_request
  | Observe : Client_delivery.observation -> unit signal_request
  | Inbox_read : { name : string; created : float } -> unit signal_request
  | Unconfirmed : (string * float) list signal_request
  | Sweep : unit signal_request
  | Next_expiry : float option signal_request
  | Close : unit signal_request
  | Connect : Mesh_mail_ids.Identity.t ->
      (Client_delivery.stream, Client_delivery.stream_refusal) result signal_request
  | Acknowledge : Mesh_mail_ids.Identity.t * Mesh_mail_ids.Hex32.t -> bool signal_request

let signals declarations runtime =
  List.map (fun (module C : Client_intf.CLIENT) ->
    Signal (C.name, (module C.Signal), C.Signal.create runtime)) declarations

let apply_signal : type a. signal_instance -> a signal_request -> a =
 fun (Signal (_, (module S), state)) -> function
  | Send request -> S.send state request
  | Target facts -> S.target state facts
  | Observe observation -> S.observe state observation
  | Inbox_read { name; created } -> S.note_inbox_read state ~name ~created
  | Unconfirmed -> S.unconfirmed state
  | Sweep -> S.sweep state
  | Next_expiry -> S.next_expiry state
  | Close -> S.close state
  | Connect identity -> S.connect state identity
  | Acknowledge (identity, notification) -> S.acknowledge state identity notification

let signal_call : type a. signals -> name:string -> a signal_request -> a option =
 fun instances ~name request ->
  let matches = match request with
    | Send request -> request.agent = name
    | Target facts -> facts.identity.agent = name
    | _ -> true
  in
  if not matches then None else
  match List.find_opt (fun (Signal (client, _, _)) -> client = name) instances with
  | None -> None
  | Some instance -> Some (apply_signal instance request)

let signal_broadcast instances request =
  List.iter (fun instance -> apply_signal instance request) instances
let signal_unconfirmed instances = List.concat_map (fun instance -> apply_signal instance Unconfirmed) instances
let signal_next_expiry instances =
  List.fold_left (fun earliest instance ->
    match earliest, apply_signal instance Next_expiry with
    | None, at | at, None -> at
    | Some a, Some b -> Some (Float.min a b)) None instances

type instance = Instance :
  (module Client_intf.CLIENT with type Observation.t = 'state) * 'state -> instance

type view = View :
  (module Client_intf.CLIENT with type Observation.t = 'state
                            and type Observation.view = 'view) * 'state * 'view -> view

let instantiate (module C : Client_intf.CLIENT) environment =
  Instance ((module C), C.Observation.create environment)
let name (Instance ((module C), _)) = C.name
let view (Instance ((module C), state)) round =
  View ((module C), state, C.Observation.view state round)
let describe ?claude_profile (View ((module C), state, view)) ~pid =
  C.Observation.describe ?claude_profile state view ~pid
let flush (Instance ((module C), state)) = C.Observation.flush state
