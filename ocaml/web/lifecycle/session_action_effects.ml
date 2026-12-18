(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

type t = {
  run : env:(string * string) list -> executable:string -> args:string list -> stdin:string option -> timeout:float ->
        Helper_process.outcome;
  deps : Launch_owner.deps;
  launch : Launch_owner.t;
  view : View_accounts.t;
  describe : prune:bool -> json list -> json list;
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  platform : string option;
  conf_dir : string;
  settings_slots : Eio.Semaphore.t;
  work_command : string -> string option;
  flow : string -> unit;
}

let create ~mgr ~clock ~launch ~view ~describe ~platform ~work_command ~install_dir ~conf_dir =
  {
    launch;
    run =
      (fun ~env ~executable ~args ~stdin ~timeout ->
        Helper_process.run ~mgr ~clock ~env ~executable ~args ~stdin ~timeout Helper_process.Whole);
    deps = Launch_owner.deps launch;
    view;
    describe;
    clock = (clock :> float Eio.Time.clock_ty Eio.Resource.t);
    platform;
    conf_dir;
    settings_slots = Eio.Semaphore.make 4;
    work_command;
    flow =
      (fun event ->
        match
          G7a_routes.flow_write ~clock ~mgr ~getenv:(Launch_owner.deps launch).Launch_owner.getenv ~install_dir ~conf_dir
            event
        with
        | G7a_routes.Answered { code = 0; _ } -> ()
        | G7a_routes.Answered _ | G7a_routes.No_answer ->
            print_endline "flow: unable to record event";
            flush stdout);
  }

let sys_platform =
  match View_policy.platform with View_policy.Linux -> "linux" | View_policy.Darwin -> "darwin" | View_policy.Other -> "unknown"

let log_line line =
  print_endline line;
  flush stdout

let str = function `String s -> s | other -> G7b_py.to_str other
let field k j = G7b_py.get_or_null j k
let crash m = raise (G7b_py.Crash m)

(* the JSON of a decoded answer: one value, as json.loads *)
let decode text =
  Mesh_jsonl_value.decode
    { Mesh_jsonl_value.max_bytes = String.length text + 1; max_depth = 128; invalid_utf8 = Reject }
    (String.trim text)

let child_env t = Mesh_work_api.child_env ~getenv:t.deps.Launch_owner.getenv

(* [_accounts_program]: a dict, or AccountsUnavailable with its code and candidates *)
let run_accounts_program t ?program ?(timeout = 10.) ?env ?request args : (json, G7b_switch.accounts_failure) result G7b_error.r =
  let unavailable ?code ?candidates message = Ok (Error { G7b_switch.message; code; candidates }) in
  let program = match program with Some (`String p) when p <> "" -> Some p | Some _ | None -> t.platform in
  match program with
  | None -> unavailable ~code:"helper-unavailable" "mesh-platform not found"
  | Some executable -> (
      let env =
        match env with
        | Some (`Assoc l) when l <> [] -> List.map (fun (k, v) -> (k, str v)) l
        | Some _ | None -> child_env t
      in
      let stdin = Option.map Py_json.dumps request in
      match t.run ~env ~executable ~args:("accounts" :: args) ~stdin ~timeout with
      | Helper_process.No_answer -> unavailable ~code:"helper-unavailable" "TimeoutError()"
      | Helper_process.Exited { code; output } -> (
          match decode output with
          | Error _ -> unavailable "ValueError('invalid JSON answer')"
          | Ok (`Assoc _ as answer) when code = 0 -> Ok (Ok answer)
          | Ok (`Assoc _ as answer) ->
              let candidates = match field "candidates" answer with `List l -> Some l | _ -> None in
              let code = match field "code" answer with `String c -> Some c | _ -> None in
              unavailable ?code ?candidates (str (field "error" answer))
          | Ok other -> unavailable (str other)))

(* [_session_settings_program]: four at once, a fifth is refused; mesh-platform session-settings MODE *)
let run_settings_program t ~mode ~agent ~argv settings =
  let busy = Error (http Service_unavailable ~text:"Session settings helper busy") in
  let unavailable = Error (http Service_unavailable ~text:"Session settings helper unavailable") in
  if Eio.Semaphore.get_value t.settings_slots = 0 then busy
  else (
    Eio.Semaphore.acquire t.settings_slots;
    Fun.protect ~finally:(fun () -> Eio.Semaphore.release t.settings_slots) @@ fun () ->
    guard @@ fun () ->
    let kind =
      match Launch_agent.Resumable.of_string agent with Some k -> k | None -> crash ("KeyError: " ^ agent)
    in
    let argv = List.map str (G7b_py.list_items argv) in
    let options, tail = Launch_grammar.settings_option_groups kind ~saved:(mode = "inspect") argv in
    if mode = "apply" && tail <> [] then Error (conflict "Unread launch arguments prevent a settings change")
    else
      match t.platform with
      | None -> unavailable
      | Some executable -> (
          let request =
            `Assoc
              ([
                 ("agent", `String agent);
                 ("options", `List (List.map (fun g -> `List (List.map (fun s -> `String s) g)) options));
                 ("tail", `List (List.map (fun s -> `String s) tail));
               ]
              @ settings)
          in
          match
            t.run ~env:(child_env t) ~executable ~args:[ "session-settings"; mode ]
              ~stdin:(Some (Py_json.dumps request)) ~timeout:3.
          with
          | Helper_process.Exited { code = 0; output } -> (
              match decode output with Ok (`Assoc _ as answer) -> Ok answer | Ok _ | Error _ -> unavailable)
          | Helper_process.Exited _ | Helper_process.No_answer -> unavailable))

let relaunches_bound_in_place raw =
  match if G7b_py.is_dict raw then field "pty_capabilities" raw else `Null with
  | `List caps -> List.mem (`String "agent_relaunch_v1") caps && List.mem (`String "agent_relaunch_bound_v1") caps
  | _ -> false

let unavailable_identity = conflict "The agent process identity is unavailable; nothing was stopped"

(* [_foreground_process_identity] then [_settings_process_binding] *)
let process_binding (module H : G7b_host.HOST) ~source agent =
  let pid = field "pid" agent in
  match pid with
  | `Int p when p > 0 && field "foreground" agent = `Bool true -> (
      let* reply = H.host (`Assoc [ ("op", `String "processes"); ("pids", `List [ pid ]) ]) in
      guard @@ fun () ->
      let rows = field "processes" reply in
      let row = match rows with `List [ r ] -> r | _ -> `Null in
      let ok =
        G7b_py.is_dict reply
        && field "version" reply = `Int 1
        && field "complete" reply = `Bool true
        && field "errors" reply = `List []
        && G7b_py.is_dict row
        && field "pid" row = `Int p
        && (match (field "sid" row, field "pid" source) with `Int s, `Int sp -> s = sp | _ -> false)
      in
      if not ok then Error unavailable_identity
      else
        match field "incarnation" row with
        | `String i
          when String.length i >= 1 && String.length i <= 19 && i.[0] <> '0'
               && String.for_all (fun c -> c >= '0' && c <= '9') i
               && (String.length i < 19 || String.compare i "9223372036854775807" <= 0) ->
            let input_at = field "last_input" source in
            if not (G7b_py.finite_number input_at) then Error unavailable_identity
            else Ok (`Assoc [ ("agent_pid", pid); ("agent_incarnation", `String i); ("agent_input_at", input_at) ])
        | _ -> Error unavailable_identity)
  | _ -> Error (conflict "The requesting foreground agent is unavailable; nothing was stopped")

module Ctx = Session_opencode_effects.Ctx

(* pimcp.profile_overlay_matches: the private overlay made for this profile *)
let overlay_matches ~overlay ~conf_dir ~profile =
  let root = Filename.concat conf_dir "pi-agent-overlays" in
  let realpath p = Result.to_option (Launch_settings.realpath ~strict:true p) in
  let private_dir p =
    match Unix.lstat p with
    | s -> s.Unix.st_kind = Unix.S_DIR && s.st_uid = Unix.geteuid () && s.st_perm land 0o7777 = 0o700
    | exception Unix.Unix_error _ -> false
  in
  (not (Filename.is_relative overlay))
  && (match (realpath (Filename.dirname overlay), realpath root) with Some a, Some b -> a = b | _ -> false)
  && private_dir root && private_dir overlay
  && match Unix.readlink (Filename.concat overlay "sessions") with
     | target -> target = Filename.concat profile "sessions"
     | exception Unix.Unix_error _ -> false

exception Unbound

let pid_of observed = match field "pid" observed with `Int p when p > 0 -> p | _ -> raise Unbound

let binding_fields (b : Account_context.binding) =
  [ ("process_pid", `Int b.pid); ("process_start", `String b.process_start) ]

let merge context extra = match context with `Assoc l -> `Assoc (List.filter (fun (k, _) -> not (List.mem_assoc k extra)) l @ extra) | _ -> crash "TypeError: context"

let profile_context t ~account ~agent ~revision =
  Result.map
    (Option.map Launch_owner.launch_context_json)
    (Launch_accounts.profile_launch_context t.deps.Launch_owner.accounts ~account:(Some account) ~agent:(Some agent)
       ~expected_revision:revision)

let changed = conflict "Account profile context changed; nothing was stopped"

let string_list j = List.map str (G7b_py.list_items j)

let default_unavailable = conflict "Default account context is unavailable; nothing was stopped"

(* Darwin exposes only a yes/no confirmation, never the process environment. *)
let confirm_darwin_context ~configuration_only ~confirm ~kind ~context ~environ =
  match Account_context.profile_environment_keys kind with
  | Error _ -> Error default_unavailable
  | Ok (variable, overrides) ->
      let overrides = if configuration_only then [] else overrides in
      let root = str (field "config" (field "roots" context)) in
      let implicit = if kind = "claude" then
          match field "HOME" (field "env" context) with `String h -> Some h | _ -> None
        else None in
      let fallback =
        if field "id" context <> `String "default" then None
        else if kind = "claude" then implicit
        else match List.assoc_opt "HOME" environ with
          | Some home -> (match Account_context.default_context kind [ ("HOME", home) ] with
              | Ok c when c.root = root -> Some home | Ok _ | Error _ -> None)
          | None -> None
      in
      let* matched = if implicit <> None then Ok false
        else confirm ~key:variable ~expected:root ~unset:overrides in
      let* matched = if matched then Ok true else match fallback with
        | Some home -> confirm ~key:"HOME" ~expected:home ~unset:(variable :: overrides)
        | None -> Ok false
      in
      if matched then Ok () else Error default_unavailable

let darwin_switch_observation t host ~configuration_only ~source ~observed ~kind ~context =
  match source with
  | None -> Error default_unavailable
  | Some source ->
      let* identity = process_binding host ~source observed in
      let pid = field "agent_pid" identity and incarnation = field "agent_incarnation" identity in
      let confirm ~key ~expected ~unset =
        let request = `Assoc [ ("key", `String key); ("expected", `String expected);
                              ("unset", `List (List.map (fun k -> `String k) (List.sort_uniq String.compare unset))) ] in
        let* answer = run_accounts_program t ~request [ "confirm-environment"; str pid; str incarnation ] in
        match answer with
        | Ok (`Assoc [ ("matches", `Bool b) ]) -> Ok b
        | Ok _ | Error _ -> Error default_unavailable
      in
      let* () = confirm_darwin_context ~configuration_only ~confirm ~kind ~context ~environ:t.deps.Launch_owner.process_env in
      Ok (merge context [ ("process_pid", pid); ("process_start", incarnation) ])

(* accountswitch.process_default_context of the observed foreground agent, read in [proc_root] *)
let observe_default ?(configuration_only = false) ~proc_root ~kind observed =
  match observed with
  | None -> Ok None
  | Some observed -> (
      try
        if field "type" observed <> `String kind || field "foreground" observed <> `Bool true then raise Unbound;
        (* Darwin uses [darwin_switch_observation], without procfs. *)
        if sys_platform = "darwin" then raise Unbound;
        let selected = if configuration_only then
            match Ctx.process_environment ~proc_root ~pid:(pid_of observed)
                    ~selected:["HOME"; (if kind = "codex" then "CODEX_HOME" else "CLAUDE_CONFIG_DIR")] with
            | Error e -> Error e
            | Ok (values, binding) -> Result.map (fun c -> c, binding) (Account_context.default_context kind values)
          else Ctx.process_default_context ~proc_root ~kind ~pid:(pid_of observed)
        in
        match selected with
        | Ok (c, b) -> Ok (Some (c, b))
        | Error _ -> raise Unbound
      with Unbound -> Error default_unavailable)

(* [_switch_profile_context(account, agent, expected_revision, observed_agent, source)] *)
let profile_switch_context t host ~account ~kind ~(revision : json) ?observed ?(source : json option)
    ?(configuration_only = false) () =
  let account = match account with `String a -> a | other -> G7b_py.to_str other in
  let revision = match revision with `String r -> Some r | _ -> None in
  let environ = t.deps.Launch_owner.process_env in
  let result = match kind with
  | "opencode" -> (
      if account = "default" then Error (conflict "OpenCode switching requires two named profiles")
      else
        let* context = profile_context t ~account ~agent:kind ~revision in
        match (context, observed) with
        | None, _ -> Error changed
        | Some context, None -> Ok context
        | Some context, Some observed -> (
            try
              if field "type" observed <> `String "opencode" || field "foreground" observed <> `Bool true || sys_platform <> "linux"
              then raise Unbound;
              let expected = match field "env" context with `Assoc l -> List.map (fun (k, v) -> (k, str v)) l | _ -> [] in
              let unset = List.filter (fun k -> k <> "OPENCODE_CONFIG_CONTENT") (string_list (field "unset" context)) in
              match Ctx.process_environment ~proc_root:"/proc" ~pid:(pid_of observed) ~selected:(List.map fst expected @ unset) with
              | Error _ -> raise Unbound
              | Ok (values, binding) ->
                  if
                    List.exists (fun (k, v) -> List.assoc_opt k values <> Some v) expected
                    || List.exists (fun k -> match List.assoc_opt k values with Some v -> v <> "" | None -> false) unset
                  then raise Unbound;
                  Ok (merge context (binding_fields binding))
            with Unbound -> Error changed))
  | "pi" -> (
      if account = "default" then Error (conflict "Pi switching requires two named profiles")
      else
        let* context = profile_context t ~account ~agent:kind ~revision in
        guard @@ fun () ->
        let context = match context with Some c -> c | None -> crash "TypeError: 'NoneType' object is not subscriptable" in
        match observed with
        | None -> Ok context
        | Some observed -> (
            if field "type" observed <> `String "pi" || field "foreground" observed <> `Bool true then
              Error (conflict "Foreground Pi process unavailable; nothing was stopped")
            else
              let overrides = string_list (field "unset" context) in
              let roots = field "roots" context in
              try
                let history = match field "history" roots with `String h -> h | _ -> raise Unbound in
                (* the macOS observation (_darwin observe-pi-overlay) is not ported *)
                if sys_platform <> "linux" then raise Unbound;
                match
                  Ctx.process_environment ~proc_root:"/proc" ~pid:(pid_of observed)
                    ~selected:([ "PI_CODING_AGENT_DIR"; "PI_CODING_AGENT_SESSION_DIR" ] @ overrides)
                with
                | Error _ -> raise Unbound
                | Ok (values, binding) ->
                    if
                      List.exists (fun k -> match List.assoc_opt k values with Some v -> v <> "" | None -> false) overrides
                      || List.assoc_opt "PI_CODING_AGENT_SESSION_DIR" values <> Some history
                    then raise Unbound;
                    let overlay = Option.value (List.assoc_opt "PI_CODING_AGENT_DIR" values) ~default:"" in
                    let config = str (field "config" roots) in
                    if not (Eio_unix.run_in_systhread ~label:"pi-overlay" (fun () -> overlay_matches ~overlay ~conf_dir:t.conf_dir ~profile:config))
                    then raise Unbound;
                    Ok (merge context (binding_fields binding))
              with Unbound -> Error (conflict "Pi account context unavailable; nothing was stopped")))
  | ("claude" | "codex") when sys_platform = "darwin" && Option.is_some observed ->
      let observed = Option.get observed in
      if field "type" observed <> `String kind || field "foreground" observed <> `Bool true then Error default_unavailable
      else
        let* context = if account = "default" then
            Launch_effects.default_switch_context ~environ ~agent:kind ~expected_revision:revision
          else let* context = profile_context t ~account ~agent:kind ~revision in
            match context with Some c -> Ok c | None -> Error changed
        in
        darwin_switch_observation t host ~configuration_only ~source ~observed ~kind ~context
  | _ -> (
      let unavailable = default_unavailable in
      match observe_default ~configuration_only ~proc_root:"/proc" ~kind observed with
      | Error e -> Error e
      | Ok selected -> (
          if account <> "default" then
            let* context = profile_context t ~account ~agent:kind ~revision in
            guard @@ fun () ->
            match selected with
            | None -> Ok (match context with Some c -> c | None -> `Null)
            | Some ((c : Account_context.context), b) ->
                let context = match context with Some c -> c | None -> crash "TypeError: 'NoneType' object is not subscriptable" in
                if field "config" (field "roots" context) <> `String c.root then Error unavailable
                else Ok (merge context (binding_fields b))
          else
            match selected with
            | None -> Launch_effects.default_switch_context ~environ ~agent:kind ~expected_revision:revision
            | Some ((c : Account_context.context), b) ->
                (* Reuse the launch constructor with the observed store and layout,
                   never with the current service environment. *)
                let selected = match c.claude_home with
                  | Some home -> [ ("HOME", home) ]
                  | None -> [ ((if kind = "codex" then "CODEX_HOME" else "CLAUDE_CONFIG_DIR"), c.root) ]
                in
                let* context = Launch_effects.default_switch_context ~environ:selected ~agent:kind ~expected_revision:revision in
                Ok (merge context (binding_fields b))))
  in
  Result.map (fun context -> if configuration_only then Launch_effects.configuration_launch_context context else context) result

(* the layout of _conversation_layout: the folder variable and the home folder *)
let found_conversation t ~kind ~sid ~account =
  guard @@ fun () ->
  let variable, default =
    match kind with
    | "claude" -> ("CLAUDE_CONFIG_DIR", ".claude")
    | "codex" -> ("CODEX_HOME", ".codex")
    | _ -> crash "TypeError: cannot unpack non-iterable NoneType object"
  in
  let sid = str sid in
  let root =
    match account with
    | None ->
        let configured = Option.value (t.deps.Launch_owner.getenv variable) ~default:"" in
        Some
          (if (not (Filename.is_relative configured)) && configured <> "" then configured
           else Filename.concat (Mesh_pycompat.expanduser ~environ:t.deps.getenv "~") default)
    | Some account ->
        let accounts = View_accounts.accounts t.view in
        Option.map
          (fun (f : G5_ids.Folder.t) -> (f :> string))
          (G5_aliases.account_folder
             { G5_aliases.accounts = accounts.Front_config.declared; launch_profiles = accounts.launch_profiles }
             ~account ~kind)
  in
  Ok (Eio_unix.run_in_systhread ~label:"conversation" (fun () -> Restore_launch.conversation_found_in_root ~root ~kind ~sid))

let has_conversation t ~kind ~sid context =
  guard @@ fun () ->
  let sid = str sid in
  let roots = field "roots" context in
  match kind with
  | "pi" ->
      let history = match field "history" roots with `String h -> Some h | _ -> crash "KeyError: 'history'" in
      Ok
        (Eio_unix.run_in_systhread ~label:"conversation" (fun () ->
             Restore_launch.pi_session_path ~environ:t.deps.Launch_owner.process_env
               ~home:(Mesh_pycompat.expanduser ~environ:t.deps.getenv "~") sid history
             <> None))
  | "opencode" ->
      let environ = Session_opencode_effects.profile_environ ~process_env:t.deps.Launch_owner.process_env context in
      let home = Mesh_pycompat.expanduser ~environ:t.deps.getenv "~" in
      Ok
        (Eio_unix.run_in_systhread ~label:"conversation" (fun () ->
             Mesh_agent_discover.opencode_session_exists ~home ~environ sid))
  | _ ->
      let root = match field "config" roots with `String r -> Some r | _ -> crash "KeyError: 'config'" in
      Ok (Eio_unix.run_in_systhread ~label:"conversation" (fun () -> Restore_launch.conversation_found_in_root ~root ~kind ~sid))

(* ------------------------------------------- the listing's sessionRequests *)

let append fields = function `Assoc l -> `Assoc (l @ fields) | other -> other

(* _with_account_labels: Requests.public, and for a switch the labels of both accounts (_account_label_of: the
   default account's label, else account_label on the alias cache, by the source's agent) *)
let with_account_labels t item =
  let item = G7b_action_routes.public item in
  match field "action" item with
  | `String "switch_account" ->
      let a = View_accounts.accounts t.view in
      let state = { G5_aliases.accounts = a.Front_config.declared; launch_profiles = a.launch_profiles } in
      (* item["source"]["agent"]: a stored row without it fails the whole read (the listing keeps its last value) *)
      let backend =
        match field "source" item with
        | `Assoc l -> (
            match List.assoc_opt "agent" l with
            | Some (`String b) -> Some b
            | Some _ -> None (* account_label with no backend label: the alias's label *)
            | None -> crash "KeyError: 'agent'")
        | _ -> crash "TypeError: the request's source is not an object"
      in
      let label = function
        | `String "default" -> `String "Default account"
        | `String account -> `String (G5_aliases.label state ~account ~backend)
        | other -> other (* account_label of a value no alias has: the value itself *)
      in
      append [ ("account_label", label (field "account" item)); ("from_label", label (field "from_account" item)) ] item
  | _ -> item

(* _with_launch_options: a pending create with a preset carries the option tokens its launch will add and the
   revision of the file they came from, both from one reading of the options (AGENT_OPTIONS_LOCK); a file that
   cannot be read gives no tokens *)
let revision_of (o : Front_config.options) = match o.revision with Some r -> Launch_settings.revision_hex r | None -> ""

let with_launch_options t item =
  match (field "action" item, field "preset" item) with
  | `String "create", preset when G7b_py.truthy preset ->
      let o = Front_config.call t.deps.Launch_owner.config_hub Front_config.Options in
      (* stored_options(preset): AGENT_OPTIONS.get(kind, ()), so an unknown preset has none; its 409 gives "" *)
      let tokens = match Launch_owner.stored_of_options o (str preset) with Ok tokens -> tokens | Error _ -> [] in
      append
        [
          ("options", `String (if tokens = [] then "" else Launch_shlex.join tokens));
          ("options_revision", `String (revision_of o));
        ]
        item
  | _ -> item

let listed_requests t items = List.map (fun item -> with_launch_options t (with_account_labels t item)) items

let pending t (module H : G7b_host.HOST) : (module Front_session_actions.PENDING) =
  let d = t.deps in
  let launch_settings () = (Front_config.call d.Launch_owner.config_hub Front_config.Launch).settings in
  let presets () =
    let enabled = Launch_settings.enabled_agents (launch_settings ()) in
    List.filter (fun (p, _) -> List.mem p enabled) d.catalogue
  in
  let accounts_state () =
    let a = View_accounts.accounts t.view in
    { G5_aliases.accounts = a.Front_config.declared; launch_profiles = a.launch_profiles }
  in
  (module struct
    include (
      Front_session_actions.Unwired (H) : Front_session_actions.PENDING with type context = json and type lease := unit)

    let log = log_line
    let platform = sys_platform
    let native_profile_mode () = View_accounts.native_profile_mode t.view

    let describe listed =
      match t.describe ~prune:true (G7b_py.list_items listed) with
      | rows -> `Assoc [ ("mesh", `List rows) ]
      | exception (Eio.Cancel.Cancelled _ as e) -> raise e
      | exception G7b_py.Crash m -> crash m
      | exception e -> crash ("describe: " ^ Printexc.to_string e)

    let is_dir p = try Sys.is_directory p with Sys_error _ -> false
    let allows_cwd cwd = Launch_settings.allows_cwd (launch_settings ()) cwd = Ok true

    let agent_enabled p =
      match Launch_agent.Preset.of_string p with Some p -> List.mem_assoc p (presets ()) | None -> false

    let resumable a =
      List.exists
        (fun (p, _) ->
          let agent = Launch_agent.Agent.to_string (Launch_agent.Agent.of_preset p) in
          agent = a
          &&
          match Mesh_agentcap.agent_of_string agent with
          | Some ag -> Mesh_agentcap.status ag Mesh_agentcap.Resume = Mesh_agentcap.Supported
          | None -> false)
        (presets ())

    (* the operator's switch: discover.proc_start of the process the browser named (read in /proc off the loop, as
       the listing reads it), and the profile helper's public listing on the launch owner's helper slots *)
    let proc_start = function
      | `Int pid when pid > 0 ->
          Ok
            (Eio_unix.run_in_systhread ~label:"proc-start" (fun () ->
                 Mesh_agent_discover_fs.(start_json (proc_start pid))))
      | _ -> Ok (`Int 0)

    let profiles_list () = Ok (G5_accounts_front.operator_profiles d.managed)

    (* one reading: the revision the owner approved names the tokens stored *)
    let launch_options () =
      let o = Front_config.call d.config_hub Front_config.Options in
      (revision_of o, Launch_owner.stored_of_options o)

    let declared_accounts () =
      ignore (View_accounts.refresh t.view);
      Ok ()

    let accounts_projection () = G7b_py.list_items (G5_aliases.projection (accounts_state ()))
    let account_label account backend = G5_aliases.label (accounts_state ()) ~account ~backend:(Some backend)
    let accounts_file_state () = Session_self_accounts.file_state (View_accounts.accounts t.view).Front_config.file
    let accounts_file = Filename.concat t.conf_dir "accounts.json"

    let account_environment account agent =
      Launch_accounts.account_environment d.accounts ~account ~agent:(Some agent)

    let accounts_program ?program ?timeout ?env ?request args = run_accounts_program t ?program ?timeout ?env ?request args

    let switch_profile_context ~account ~kind ~revision ?observed ?source () =
      profile_switch_context t (module H) ~account ~kind ~revision ?observed ?source ()

    (* the execution of an approved create, restart or settings change *)
    let stored_options = Launch_owner.stored_options d

    let agent_type preset =
      match Launch_agent.Preset.of_string preset with
      | Some p -> Ok (Launch_agent.Agent.to_string (Launch_agent.Agent.of_preset p))
      | None -> Error (Crash ("KeyError: " ^ preset))

    (* effective_launch(preset, approved_options, ()) *)
    let effective_launch preset options =
      match Launch_agent.Preset.of_string preset with
      | None -> Error (Crash ("KeyError: " ^ preset))
      | Some p -> (
          match Launch_plan.refusal p options with
          | Some refused ->
              Error
                (bad_request
                   (Printf.sprintf
                      "Launch refused: %s is not allowed in the launch options (it removes the agent's approvals or \
                       its sandbox, or it picks its conversation)"
                      refused))
          | None -> (
              match List.assoc_opt p (presets ()) with
              | Some argv -> Ok (argv @ options)
              | None -> Error (Crash ("KeyError: " ^ preset))))

    let new_uuid = Launch_owner.uuid4
    let new_session start = Launch_owner.new_session t.launch start

    let relaunch =
      Session_relaunch.create ~launch:t.launch ~view:t.view ~describe:t.describe ~conf_dir:t.conf_dir
        ~switch_context:(fun ~account ~kind ~revision ?observed ?source ?configuration_only () ->
          profile_switch_context t (module H) ~account ~kind ~revision ?observed ?source ?configuration_only ())
        ~accounts_program:(fun args request ->
          let* answer = run_accounts_program t ~request args in
          match answer with
          | Ok answer -> Ok answer
          | Error (f : G7b_switch.accounts_failure) -> Error (Accounts_unavailable { message = f.message; code = f.code }))

    let restart_profile_context ~source ~account ~known_agent =
      Session_relaunch.restart_profile_context relaunch ~source ~account ~known_agent ~switch:false

    let conversation_found_in_root ~root ~kind ~sid =
      let root = match root with `String r -> Some r | _ -> None in
      Ok (Eio_unix.run_in_systhread ~label:"conversation" (fun () ->
              Restore_launch.conversation_found_in_root ~root ~kind ~sid:(str sid)))

    let resume_argv ?strict agent context =
      Restore_launch.resume_argv ?strict ~install:d.lh.Lh_types.install ~fs:(Launch_fs.real ~env:d.getenv)
        ~environ:d.process_env ~home:(Mesh_pycompat.expanduser ~environ:d.getenv "~") agent context

    let replace_session ?phase ?switch ?settings_guard ?settings_binding ~old_name ~old_created ~base ~cwd ~command
        ~agent ~known_agent ~account ~source () =
      Session_relaunch.replace_session relaunch (module H) ?phase ?switch ?settings_guard ?settings_binding ~old_name
        ~old_created ~base ~cwd ~command ~agent ~known_agent ~account ~source ()

    let confirm_operator_restart ~source ~previous =
      let failed = conflict "The resumed agent could not be verified. Check the terminal. If the agent has exited, close the empty terminal and recover the conversation from History." in
      (* The host acknowledges command submission before the shell executes it. Use a fresh
         process listing and require the resumed agent to survive the initial observation. *)
      let same key row = G7b_py.eq (field key row) (field key previous) in
      let same_meta key row = G7b_py.eq (field key (G7b_py.meta row)) (field key (G7b_py.meta previous)) in
      let candidate rows =
        List.find_opt (fun row -> same "name" row && same "pid" row && same_meta "nonce" row
          && same_meta "account" row && same_meta "account_context_revision" row
          && not (same "created" row)) rows
      in
      let monotonic () = Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9 in
      let deadline = monotonic () +. 20. in
      let rec wait incarnation observed =
        let* rows = H.list () in
        match candidate rows with
        | Some row when G7b_py.eq (field "created" row) incarnation ->
            let agent = match t.describe ~prune:false [row] with
              | [entry] when G7b_py.is_dict (field "agent" entry) -> field "agent" entry
              | _ -> `Assoc []
            in
            let pid = field "pid" agent in
            let identity_source = field "identity_source" agent in
            let exact = G7b_py.eq (field "type" agent) (field "agent" source)
              && G7b_py.eq (field "session_id" agent) (field "restart_conversation" source)
              && G7b_py.is_true (field "foreground" agent)
              && not (G7b_py.truthy (field "provisional" agent))
              && not (G7b_switch.guessed_source identity_source)
              (* The resume argument is visible even on Codex's pre-conversation update prompt. *)
              && not (List.mem identity_source [ `String "argv_resume"; `String "argv" ])
              && (match pid with `Int p -> p > 0 | _ -> false)
              && not (G7b_py.eq pid (field "agent_pid" source))
            in
            let now = monotonic () in
            (match observed with
            | Some (previous_pid, since) when exact && G7b_py.eq pid previous_pid && now -. since >= 1. -> Ok ()
            | _ when now >= deadline -> Error failed
            | _ ->
                let observed = if not exact then None else
                  match observed with
                  | Some (previous_pid, _) when G7b_py.eq pid previous_pid -> observed
                  | _ -> Some (pid, now)
                in
                Eio.Time.sleep t.clock 0.25;
                wait incarnation observed)
        | _ -> Error failed
      in
      let* rows = H.list () in
      match candidate rows with
      | Some row -> wait (field "created" row) None
      | None -> Error failed

    (* the account switch's execution *)
    let with_conversation context conversation = merge context [ ("conversation", conversation) ]
    let validate_switch_binding = Session_request_db.switch_binding
    let carry_env kind = Session_switch_effects.carry_env ~child_env:(child_env t) ~getenv:d.getenv kind
    let work_command name = t.work_command name

    let helper_snapshot ?max_bytes path =
      match Eio_unix.run_in_systhread ~label:"switch" (fun () -> Session_switch_effects.helper_snapshot ?max_bytes path) with
      | r -> Ok r
      | exception (Eio.Cancel.Cancelled _ as e) -> raise e

    type lease = Session_switch_effects.lease

    let legacy_switch_begin ~item ~raw =
      Eio_unix.run_in_systhread ~label:"switch" (fun () ->
          Session_switch_effects.legacy_switch_begin ~conf:t.conf_dir ~request_id:(G7b_py.item item "id")
            ~name:(G7b_py.item raw "name") ~created:(G7b_py.item raw "created"))

    let legacy_phase = Session_switch_effects.legacy_phase

    (* a few system calls, run in place: the end must happen even in a cancelled fiber *)
    let legacy_switch_end lease ~completed = Session_switch_effects.legacy_switch_end lease ~completed

    (* [_flow_record(event)]: best effort *)
    let flow_record event =
      t.flow (Py_json.dumps event);
      Ok ()

    (* respawn.forget_live(name, created) *)
    let forget_live name created =
      match
        Eio_unix.run_in_systhread ~label:"respawn" (fun () ->
            Lifecycle_stores.Respawn.forget_live (Lifecycle_stores.conf_dir t.conf_dir) name (Some created))
      with
      | () -> Ok ()
      | exception (Eio.Cancel.Cancelled _ as e) -> raise e
      | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (Os_error (Printexc.to_string e))

    let native_switch_has_conversation ~kind ~sid context = has_conversation t ~kind ~sid context
    let conversation_found ~kind ~sid ~account = found_conversation t ~kind ~sid ~account
    let settings_program ~mode ~agent ~argv settings = run_settings_program t ~mode ~agent ~argv settings
    let settings_process_binding ~source agent = process_binding (module H) ~source agent
    let home = Mesh_pycompat.expanduser ~environ:d.getenv "~"

    (* the OpenCode switch's own effects (Session_opencode_effects) *)
    let profile_environ context _agent =
      Session_opencode_effects.environ_json (Session_opencode_effects.profile_environ ~process_env:d.process_env context)

    let opencode_profiles_idle roots =
      guard @@ fun () -> Ok (Eio_unix.run_in_systhread ~label:"opencode" (fun () -> Session_opencode_effects.profiles_idle roots))

    let opencode_resolved environ =
      Ok
        (Eio_unix.run_in_systhread ~label:"opencode" (fun () ->
             Session_opencode_effects.resolved d.lh d.opencode_cache (Session_opencode_effects.environ_of_json environ)))

    let opencode_version binary environ =
      guard @@ fun () ->
      Ok
        (Eio_unix.run_in_systhread ~label:"opencode" (fun () ->
             Session_opencode_effects.version d.lh d.opencode_cache binary (Session_opencode_effects.environ_of_json environ)))

    let with_transfer_storage f = Session_opencode_effects.with_transfer_storage ~conf_dir:t.conf_dir f
    let recover_opencode_checkpoint evidence fence = Session_relaunch.recover_opencode_checkpoint relaunch (module H) evidence fence

    let work_child_env () = `Assoc (List.map (fun (k, v) -> (k, `String v)) (child_env t))
    let conf_dir = t.conf_dir

    (* [_session_control_status(source)] *)
    let control_status source =
      let* listed = H.host (G7b_host.op "list" []) in
      guard @@ fun () ->
      let described = describe listed in
      let entry =
        List.find_opt
          (fun e ->
            G7b_py.eq (G7b_py.item e "id") (G7b_py.item source "id")
            && G7b_py.eq (G7b_py.item e "created") (G7b_py.item source "created"))
          (G7b_py.list_items (G7b_py.item described "mesh"))
      in
      let entry =
        match entry with
        | Some e when G7b_py.truthy (field "agent" e) && G7b_py.eq (field "type" (field "agent" e)) (G7b_py.item source "agent") -> Some e
        | Some _ | None -> None
      in
      let raw =
        List.find_opt
          (fun item ->
            G7b_py.is_dict item
            && G7b_py.eq (field "name" item) (G7b_py.item source "id")
            && G7b_py.eq (field "created" item) (G7b_py.item source "created"))
          (G7b_py.list_items listed)
      in
      let agent = match entry with Some e -> field "agent" e | None -> `Null in
      let kind = G7b_py.item source "agent" in
      let status extra =
        let base =
          [
            ("agent", kind);
            ("state", if G7b_py.truthy agent then field "status" agent else `Null);
            ("transition", `String "unavailable");
            ("launch_model", `Null);
            ("launch_effort", `Null);
            ("observed_model", `Null);
            ("observed_effort", `Null);
            ("effort_choices", `List []);
          ]
        in
        `Assoc (List.map (fun (k, v) -> match List.assoc_opt k extra with Some v -> (k, v) | None -> (k, v)) base)
      in
      if (not (G7b_py.truthy agent)) || not (List.mem kind [ `String "claude"; `String "codex" ]) then Ok (status [])
      else
        let argv = field "argv" agent in
        match settings_program ~mode:"inspect" ~agent:(str kind) ~argv:(if G7b_py.truthy argv then argv else `List []) [] with
        | Error e when is_service_unavailable e -> Ok (status [])
        | Error e -> Error e
        | Ok settings ->
            let launch =
              List.filter_map
                (fun k -> match settings with `Assoc l -> Option.map (fun v -> (k, v)) (List.assoc_opt k l) | _ -> None)
                [ "launch_model"; "launch_effort" ]
            in
            let module W = G7b_switch.Make (struct
              include Front_session_actions.Unwired (H)

              let is_dir p = try Sys.is_directory p with Sys_error _ -> false
              let allows_cwd cwd = Launch_settings.allows_cwd (launch_settings ()) cwd = Ok true
            end) in
            let conversation = W.session_control_conversation source entry in
            match (conversation, raw) with
            | Some c, Some raw when G7b_py.truthy c && relaunches_bound_in_place raw -> (
                match settings_process_binding ~source:raw agent with
                | Error e when is_http e -> Ok (status launch)
                | Error e -> Error e
                | Ok _ ->
                    Ok
                      (status
                         (launch
                         @ [
                             ("transition", `String "restart");
                             ( "effort_choices",
                               match settings with
                               | `Assoc l -> Option.value (List.assoc_opt "effort_choices" l) ~default:(`List [])
                               | _ -> `List [] );
                           ])))
            | _ -> Ok (status launch)
  end : Front_session_actions.PENDING)
