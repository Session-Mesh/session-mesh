(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The launch owner: G7b_session.ENV and G7b_new.ENV on the front's effects (POST /api/new). *)

open Lh_types

type json = Yojson.Safe.t

type deps = {
  host : (module G7b_host.HOST);
  files : Listing_files.t;
  config_hub : Front_config.t;
  accounts : Launch_accounts.t;
  managed : G5_accounts_front.t;
  config_routes : Config_routes.t;
  master : Master_token.t;
  lh : Lh_types.config;
  catalogue : (Launch_agent.Preset.t * string list) list;
  board_available : unit -> bool;
  wake_dir : string;
  pi_extension : string;
  getenv : string -> string option;
  process_env : (string * string) list;
  opencode_cache : Lh_opencode.cache;
  platform : string option;
  log : string -> unit;
}

let blocking f = Eio_unix.run_in_systhread ~label:"launch" f

let field k = function `Assoc f -> (match List.assoc_opt k f with Some v -> v | None -> `Null) | _ -> `Null
let str_field k c = match field k c with `String s -> s | _ -> ""
let strings_obj pairs = `Assoc (List.map (fun (k, v) -> (k, `String v)) pairs)

let of_lh : 'a Lh_error.r -> 'a G7b_error.r = function
  | Ok v -> Ok v
  | Error (Lh_error.Http { status; text }) -> (
      match status with
      | Lh_error.Bad_request -> Error (G7b_error.bad_request text)
      | Lh_error.Conflict -> Error (G7b_error.conflict text)
      | Lh_error.Service_unavailable -> Error (G7b_error.unavailable text))
  | Error (Lh_error.Gemini_settings_refused _ as e) ->
      Error
        (G7b_error.Http
           { status = G7b_error.Service_unavailable; text = Some (Lh_error.text e); cls = G7b_error.Gemini_settings_refused })
  | Error (Lh_error.Crash m) -> Error (G7b_error.Crash m)

let random_hex n =
  let raw = In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n) in
  String.concat "" (List.map (fun c -> Printf.sprintf "%02x" (Char.code c)) (List.of_seq (String.to_seq raw)))

(* str(uuid.uuid4()) *)
let uuid4 () =
  let b = Bytes.of_string (In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic 16)) in
  Bytes.set b 6 (Char.chr (Char.code (Bytes.get b 6) land 0x0f lor 0x40));
  Bytes.set b 8 (Char.chr (Char.code (Bytes.get b 8) land 0x3f lor 0x80));
  let h = String.concat "" (List.map (fun c -> Printf.sprintf "%02x" (Char.code c)) (List.of_seq (Bytes.to_seq b))) in
  Printf.sprintf "%s-%s-%s-%s-%s" (String.sub h 0 8) (String.sub h 8 4) (String.sub h 12 4) (String.sub h 16 4)
    (String.sub h 20 12)

(* the context dict _profile_launch_context returns *)
let launch_context_json (c : G5_aliases.Launch_context.t) =
  let folders l = `Assoc (List.map (fun (k, (f : G5_ids.Folder.t)) -> (k, `String (f :> string))) l) in
  `Assoc
    [
      ("backend", `String (G5_ids.Backend.to_string c.backend));
      ("id", `String c.id);
      ("label", `String c.label);
      ("env", folders c.env);
      ("unset", `List (List.map (fun s -> `String s) c.unset));
      ("roots", folders c.roots);
      ("registry_revision", `String (c.registry_revision :> string));
      ("context_revision", `String (c.context_revision :> string));
    ]

(* a context whose env or unset is not what the accounts program gives is never replaced by the
   ambient environment (fail closed): Python's KeyError, a 500 *)
let malformed = "KeyError: a launch context without its env and unset"

let profile_env d context =
  match context with
  | None -> Ok d.process_env
  | Some c -> (
      match Launch_effects.profile_of_json c with
      | Some p -> Ok (Launch_effects.profile_environ ~environ:d.process_env p)
      | None -> Error (G7b_error.Crash malformed))

let settings d = (Front_config.call d.config_hub Front_config.Launch).settings

let allows_cwd d cwd = Launch_settings.allows_cwd (settings d) cwd = Ok true

(* AGENT_PRESETS: the catalogue's presets the settings enable, in catalogue order *)
let presets d =
  let enabled = Launch_settings.enabled_agents (settings d) in
  List.filter (fun (p, _) -> List.mem p enabled) d.catalogue

let pi_runtime_json (r : Lh_pi.runtime) =
  `Assoc [ ("executable", `String (Abs_path.to_string r.executable)); ("overlay", `String (Abs_path.to_string r.overlay)) ]

let pi_runtime_of_json j =
  match (Abs_path.of_string (str_field "executable" j), Abs_path.of_string (str_field "overlay" j)) with
  | Some executable, Some overlay -> Some { Lh_pi.executable; overlay }
  | _ -> None

(* [_opencode_command(command, cwd, _profile_environ(context), fresh=..., require_v2=context is not None,
   profile=context, require_lock=...)]; the helper is work_command("mesh-platform") *)
let opencode_command d ?(require_lock = false) command ~cwd context ~fresh =
  blocking (fun () ->
      Result.bind (profile_env d context) @@ fun env ->
      let request =
        {
          (Lh_opencode.default_request d.lh ~command) with
          Lh_opencode.cwd;
          env = Env.of_list env;
          fresh;
          require_v2 = Option.is_some context;
          profile =
            Option.map
              (fun c -> { Lh_opencode.id = str_field "id" c; context_revision = str_field "context_revision" c })
              context;
          require_lock;
          helper = d.platform;
        }
      in
      Result.map
        (fun ((line : Shell_line.t), notice) -> ((line :> string), Option.map Lh_opencode.notice_to_string notice))
        (of_lh (Lh_opencode.opencode_command d.lh d.opencode_cache request)))

module Session_env (D : sig
  val d : deps
end) : G7b_session.ENV with type context = json = struct
  let d = D.d

  include (val d.host)

  type context = json

  let context_env c = field "env" c
  let context_revision c = str_field "context_revision" c
  let context_id c = str_field "id" c
  let context_executable c = str_field "executable" c
  let context_history_root c = str_field "history" (field "roots" c)
  let same_context a b = Yojson.Safe.equal a b
  let allows_cwd cwd = allows_cwd d cwd

  let is_home_directory cwd =
    Launch_effects.is_home_directory
      ~home:(fun () -> Launch_effects.path_home d.process_env)
      ~realpath:(fun p -> Result.to_option (Launch_settings.realpath ~strict:false p))
      cwd

  let validate_default_restore ~known_agent ~revision =
    Launch_effects.validate_default_restore ~environ:d.process_env ~known_agent ~revision

  let managed_launch_context reference =
    match G5_accounts_front.managed_launch_context d.managed reference with
    | Error `Refused -> Error (G7b_error.conflict G7b_new.managed_profile_refused)
    | Ok (m : G5_accounts_route.managed_context) ->
        let base = match reference with `Assoc f -> f | _ -> [] in
        Ok
          (`Assoc
            (base
            @ [
                ("roots", `Assoc (List.map (fun (k, (f : G5_ids.Folder.t)) -> (k, `String (f :> string))) m.roots));
                ("executable", `String (m.executable :> string));
                ("env", strings_obj m.env);
                ("unset", `List (List.map (fun s -> `String s) m.unset));
              ]))

  let profile_launch_context ~account ~known_agent ~revision =
    Result.map (Option.map launch_context_json)
      (Launch_accounts.profile_launch_context d.accounts ~account ~agent:known_agent ~expected_revision:revision)

  let switch_profile_context ~id:_ ~known_agent ~revision =
    Result.map Launch_effects.configuration_launch_context
      (Launch_effects.default_switch_context ~environ:d.process_env ~agent:(Option.value known_agent ~default:"")
         ~expected_revision:(Some revision))

  let default_launch_context = function
    | Some (("claude" | "codex") as agent) -> (
        match Launch_effects.default_switch_context ~environ:d.process_env ~agent ~expected_revision:None with
        | Error _ -> None
        | Ok (`Assoc fields) ->
            let unset = match List.assoc_opt "unset" fields with
              | Some (`List keys) -> `List (List.filter (( = ) (`String "CLAUDE_CONFIG_DIR")) keys)
              | _ -> `List []
            in
            Some (`Assoc (List.map (fun (k, v) -> (k, if k = "unset" then unset else v)) fields))
        | Ok _ -> None)
    | _ -> None

  let account_environment account agent = Launch_accounts.account_environment d.accounts ~account ~agent

  let codex_hook_trust command =
    blocking (fun () ->
        Launch_effects.prepare_codex_hook_trust
          ~trusted_executable:(fun () ->
            Launch_effects.codex_hook_trust_executable d.lh.sys (Codex_wake.clean_env d.getenv))
          command)

  let pi_runtime context =
    blocking (fun () ->
        Result.bind (profile_env d context) (fun env ->
            Result.map pi_runtime_json (of_lh (Lh_pi.pi_runtime d.lh (Env.of_list env)))))

  let pi_command command runtime session_dir =
    match pi_runtime_of_json runtime with
    | None -> Error (G7b_error.Crash "ValueError: a Pi runtime is not (executable, overlay)")
    | Some runtime ->
        Launch_effects.pi_command ~extension:d.pi_extension
          ~selected_transcript:(fun path dir ->
            blocking (fun () ->
                Restore_launch.selected_pi_transcript ~environ:d.process_env
                  ~home:(Mesh_pycompat.expanduser ~environ:d.getenv "~") path dir))
          ~runtime ~session_dir command

  let opencode_command command ~cwd context ~fresh = opencode_command d command ~cwd context ~fresh

  let gemini_command command =
    blocking (fun () -> Result.map (fun (l : Shell_line.t) -> (l :> string)) (of_lh (Lh_gemini.gemini_command d.lh command)))

  let copilot_command command =
    Result.map (fun (l : Shell_line.t) -> (l :> string)) (of_lh (Lh_copilot.copilot_command d.lh command))

  let prepare_vibe command ~cwd =
    blocking (fun () ->
        Result.map
          (fun (v : Lh_vibe.launch) ->
            {
              G7b_launch.vibe_command = (v.command :> string);
              hooks = Option.map Lh_vibe.Launch_id.to_string v.hooks;
            })
          (of_lh (Lh_vibe.prepare_vibe d.lh command ~cwd)))

  let new_nonce () = random_hex 16

  (* claudewake.launch_command(command, nonce, CLAUDE_WAKE_DIR, cwd, ptyhost.clean_env(account_env)) *)
  let claude_launch_command ~command ~nonce ~cwd ~account_env =
    let extra = match account_env with `Assoc f -> List.filter_map (fun (k, v) -> match v with `String s -> Some (k, s) | _ -> None) f | _ -> [] in
    let env =
      List.filter (fun (k, _) -> not (List.mem_assoc k extra)) (Codex_wake.clean_env d.getenv) @ extra
    in
    let nonce = match nonce with `String n -> n | _ -> "" in
    (* a wake option must never fail a launch: any error keeps the command (except Exception) *)
    let guarded f = match f () with c -> c | exception (Eio.Cancel.Cancelled _ as e) -> raise e | exception _ -> command in
    Ok
      (guarded @@ fun () ->
       blocking (fun () ->
           match
             ( Launch_shlex.split command,
               Mesh_wake_types.Nonce.of_string nonce,
               Mesh_wake_types.Abs_path.of_string d.wake_dir )
           with
           | Ok argv, Some nonce, Some directory -> (
               let board =
                 if d.board_available () && Launch_effects.claude_board_entry argv then
                   Mesh_claude_wake.Board_entry_present
                 else Mesh_claude_wake.Board_entry_absent
               in
               match
                 Mesh_claude_wake.launch_command
                   ~context:(Mesh_claude_policy.default_context ~session_env:env)
                   ~command ~nonce ~directory ~cwd ~board
               with
               | Mesh_claude_wake.Socket_added c -> c
               | Mesh_claude_wake.Kept _ -> command)
           | Error _, _, _ | Ok _, None, _ | Ok _, Some _, None -> command))

  let profile_command command context _agent =
    match Launch_effects.profile_of_json context with
    | Some p -> Launch_effects.profile_command command (Some p)
    | None -> raise (G7b_py.Crash malformed)  (* G7b_error.guard: a 500, never the bare command *)

  let with_account command environment =
    let pairs = match environment with `Assoc f -> List.filter_map (fun (k, v) -> match v with `String s -> Some (k, s) | _ -> None) f | _ -> [] in
    G5_aliases.with_account command pairs

  let issue_token name nonce = Master_token.session_token_issue d.master ~name ~nonce
  let mesh_reach_env () = List.map (fun (k, v) -> (k, `String v)) (Lh_common.Reach.to_list (Lh_common.mesh_reach_env d.lh))

  let claim_identity ~session ~agent ~sid ~evidence ~live =
    match blocking (fun () -> Listing_files.claim_launch d.files ~session ~agent ~sid ~evidence ~live) with
    | Ok (Some `Active) -> Ok G7b_session.Active
    | Ok (Some `Held) -> Ok G7b_session.Held
    | Ok (Some `Contested) | Ok None -> Ok G7b_session.Other
    | Error e -> Error (G7b_error.Os_error e)

  let forget_identity session =
    match blocking (fun () -> Listing_files.forget_identity d.files ~session) with
    | Ok () -> Ok ()
    | Error e -> Error (G7b_error.Os_error e)

  let log = d.log
end

type t = { deps : deps; new_session : ?extra:G7b_session.extra -> G7b_launch.start -> string G7b_error.r }

let create deps =
  let module S = G7b_session.Make (Session_env (struct
    let d = deps
  end)) in
  { deps; new_session = S.new_session }

let new_session t ?extra start = t.new_session ?extra start
let deps t = t.deps

let stored_of_options (options : Front_config.options) kind =
  match options.error with
  | Some e ->
      Error
        (G7b_error.conflict
           (Printf.sprintf "The stored launch options cannot be read (%s): fix or remove %s" e
              Launch_settings.agent_options_file))
  | None -> (
      match Launch_agent.Preset.of_string kind with
      | Some p -> Ok (Option.value (List.assoc_opt p options.stored) ~default:[])
      | None -> Ok [])

let stored_options d kind = stored_of_options (Front_config.call d.config_hub Front_config.Options) kind

let api_new t ~record_folder ~body =
  let d = t.deps in
  let module N = G7b_new.Make (struct
    let expand_user = Mesh_pycompat.expanduser ~environ:d.getenv
    let is_dir p = try Sys.is_directory p with Sys_error _ -> false
    let allows_cwd = allows_cwd d
    let agent_presets () = List.map (fun (p, _) -> Launch_agent.Preset.to_string p) (presets d)

    let preset_command kind =
      match Launch_agent.Preset.of_string kind with
      | Some p -> Option.map Launch_shlex.join (List.assoc_opt p (presets d))
      | None -> None

    let resumable () =
      List.sort_uniq compare
        (List.filter_map
           (fun (p, _) ->
             let agent = Launch_agent.Agent.to_string (Launch_agent.Agent.of_preset p) in
             match Mesh_agentcap.agent_of_string agent with
             | Some a when Mesh_agentcap.status a Mesh_agentcap.Resume = Mesh_agentcap.Supported -> Some agent
             | Some _ | None -> None)
           (presets d))

    let agent_type kind =
      match Launch_agent.Preset.of_string kind with
      | Some p -> Launch_agent.Agent.to_string (Launch_agent.Agent.of_preset p)
      | None -> kind

    let parse_launch_options kind value =
      let enabled = agent_presets () in
      Launch_effects.parse_launch_options ~enabled ~kind (match value with `Null -> None | v -> Some v)

    let stored_options = stored_options d

    let effective_launch kind stored per_launch =
      match Launch_agent.Preset.of_string kind with
      | None -> Error (G7b_error.Crash ("KeyError: " ^ kind))
      | Some p -> (
          let options = stored @ per_launch in
          match Launch_plan.refusal p options with
          | Some refused ->
              Error
                (G7b_error.bad_request
                   (Printf.sprintf
                      "Launch refused: %s is not allowed in the launch options (it removes the agent's approvals or \
                       its sandbox, or it picks its conversation)"
                      refused))
          | None -> (
              match List.assoc_opt p (presets d) with
              | Some argv -> Ok (argv @ options)
              | None -> Error (G7b_error.Crash ("KeyError: " ^ kind))))

    let new_uuid = uuid4
    let new_session ~extra start = t.new_session ~extra start
    let record_recent_folder cwd = if record_folder then Config_routes.record_recent_folder d.config_routes cwd
  end) in
  N.api_new ~body

type adopt_effects = {
  allows_cwd : string -> bool;
  is_home_directory : string -> bool;
  opencode_command : string -> cwd:string -> (string * string option) G7b_error.r;
  pi_runtime : unit -> json G7b_error.r;
  prepare_vibe : string -> cwd:string -> G7b_launch.vibe G7b_error.r;
}

let adopt_effects t =
  let module S = Session_env (struct
    let d = t.deps
  end) in
  {
    allows_cwd = S.allows_cwd;
    is_home_directory = S.is_home_directory;
    opencode_command = (fun command ~cwd -> S.opencode_command command ~cwd None ~fresh:false);
    pi_runtime = (fun () -> S.pi_runtime None);
    prepare_vibe = S.prepare_vibe;
  }
