(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The launch owner: G7b_session.ENV and G7b_new.ENV on the front's effects (POST /api/new). *)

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
  catalogue : (string * string list) list;
  getenv : string -> string option;
  process_env : (string * string) list;
  preparations : Client_registry.preparations;
  platform : string option;
  log : string -> unit;
}

let blocking f = Eio_unix.run_in_systhread ~label:"launch" f

let field k = function `Assoc f -> (match List.assoc_opt k f with Some v -> v | None -> `Null) | _ -> `Null
let str_field k c = match field k c with `String s -> s | _ -> ""
let strings_obj pairs = `Assoc (List.map (fun (k, v) -> (k, `String v)) pairs)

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
let client_catalogue d =
  let enabled = Client_configuration.enabled_agents (settings d) in
  Client_catalogue.create ~registry:Mesh_clients.registry ~enabled ~commands:d.catalogue

(* Select the client's preparation while retaining the validated account
   context. Unknown shell clients keep the existing pass-through behavior. *)
let prepare d ~known_agent ?(require_lock = false) ~command ~cwd context ~fresh =
  match Client_registry.preparation d.preparations known_agent with
  | None -> Ok (Client_preparation.unchanged command)
  | Some prepare ->
      let profile = match context with
        | None -> Ok None
        | Some c -> (match Launch_effects.profile_of_json c with
            | None -> Error (G7b_error.Crash malformed)
            | Some environment -> Ok (Some {
                Client_preparation.environment; id = str_field "id" c;
                revision = str_field "context_revision" c;
                history = Some (str_field "history" (field "roots" c));
              }))
      in
      Result.bind profile @@ fun profile ->
      blocking (fun () ->
          prepare { Client_preparation.command; cwd; profile; fresh; require_lock })

let activate d ~known_agent ~command ~nonce ~cwd ~account_env =
  match Option.bind known_agent (Client_registry.activation d.preparations) with
  | None -> Ok command
  | Some activate ->
      let account_env = match account_env with
        | `Assoc fields -> List.filter_map (fun (key, value) ->
            match value with `String value -> Some (key, value) | _ -> None) fields
        | _ -> []
      in
      match activate { Client_preparation.command; nonce; cwd; account_env } with
      | Keep_command -> Ok command
      | Required operation -> blocking operation
      | Optional operation ->
          match blocking operation with
          | Ok command -> Ok command
          | Error error when error = G7b_error.Cancelled -> Error error
          | Error _ -> Ok command
          | exception (Eio.Cancel.Cancelled _ as error) -> raise error
          | exception _ -> Ok command

module Session_env (D : sig
  val d : deps
end) : sig
  include G7b_session.ENV with type context = json
  type resume_runtime
  val prepare_resume_runtime : known_agent:string -> context option -> resume_runtime G7b_error.r
  val resume_runtime_command : string -> resume_runtime -> string option -> string G7b_error.r
end = struct
  let d = D.d

  include (val d.host)

  type context = json
  type resume_runtime = Client_registry.resume_runtime

  let client_policy = Client_registry.policy Mesh_clients.registry
  let managed_launch_supported = Client_registry.managed_launch_supported Mesh_clients.registry
  let conversation_id_valid = Client_registry.conversation_id_valid Mesh_clients.registry

  let context_env c = field "env" c
  let context_revision c = str_field "context_revision" c
  let context_id c = str_field "id" c
  let context_executable c = str_field "executable" c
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

  let default_launch_context agent =
    Option.bind agent (fun name ->
      Option.bind (Mesh_clients.named name) (fun (module Client) ->
        Client.Account.default_launch_context ~environ:d.process_env))

  let account_environment account agent = Launch_accounts.account_environment d.accounts ~account ~agent

  let activate_launch ~known_agent ~command ~nonce ~cwd ~account_env =
    activate d ~known_agent ~command ~nonce ~cwd ~account_env

  let prepare_launch ~known_agent ~command ~cwd context ~fresh =
    match known_agent with
    | None -> Ok (Client_preparation.unchanged command)
    | Some known_agent -> prepare d ~known_agent ~command ~cwd context ~fresh

  let prepare_resume_runtime ~known_agent context =
    blocking (fun () ->
        Result.bind (profile_env d context) (fun env ->
            match Client_registry.resume_runtime d.preparations known_agent with
            | Some prepare -> prepare env
            | None -> Error (G7b_error.Crash "Missing client resume runtime")))

  let resume_runtime_command command runtime session_dir =
    blocking (fun () -> Client_registry.resume_command runtime ~command ~session_dir)

  let new_nonce () = random_hex 16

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

type preparation = Preparation of (G7b_launch.start -> string G7b_error.r)
type t = {
  deps : deps;
  new_session : ?extra:G7b_session.extra -> G7b_launch.start -> string G7b_error.r;
  new_session_with_identity :
    ?extra:G7b_session.extra -> include_created:bool -> G7b_launch.start -> (string * json option) G7b_error.r;
  prepare_session : G7b_launch.start -> preparation G7b_error.r;
}

let create deps =
  let module S = G7b_session.Make (Session_env (struct
    let d = deps
  end)) in
  {
    deps;
    new_session = (fun ?extra start -> S.new_session ?extra start);
    new_session_with_identity = (fun ?extra ~include_created start ->
      S.new_session_with_identity ?extra ~include_created start);
    prepare_session = (fun start ->
      Result.map (fun prepared -> Preparation (fun start -> S.new_session ~prepared start))
        (S.prepare_session start));
  }

let new_session t ?extra start = t.new_session ?extra start

let new_session_before_send t ~before_send start =
  let module Host = (val t.deps.host : G7b_host.HOST) in
  let module Wrapped = struct
    let list = Host.list
    let host ?timeout request =
      match request with
      | `Assoc fields when List.assoc_opt "op" fields = Some (`String "new") -> (
          match before_send () with
          | Ok () -> Host.host ?timeout request
          | Error (G7b_error.Http h) -> Error (G7b_error.Http { h with cls = G7b_error.Host_not_reached })
          | Error G7b_error.Cancelled -> Error G7b_error.Cancelled
          | Error (G7b_error.Crash _ | Os_error _ | Whole_session_only _ | Accounts_unavailable _
                  | Switch_undone _ | Recovery_failed _ | Target_start_unconfirmed _
                  | Fence_recovery_required _ | Account_context_changed) ->
              Error (G7b_error.http ~cls:G7b_error.Host_not_reached
                       ~text:G7b_restore.intent_write_failure G7b_error.Service_unavailable))
      | _ -> Host.host ?timeout request
  end in
  let launch = create { t.deps with host = (module Wrapped) } in
  new_session launch start
let prepare_session t start = t.prepare_session start
let new_prepared_session (Preparation start_prepared) start = start_prepared start
let deps t = t.deps

let resume_argv ?strict (d : deps) agent context =
  let install = d.lh.Lh_types.install and fs = Launch_fs.real ~env:d.getenv in
  let home = Mesh_pycompat.expanduser ~environ:d.getenv "~" in
  match Mesh_clients.named (str_field "type" agent) with
  | Some (module Client) -> Client.Resume.restore ?strict ~install ~fs ~environ:d.process_env ~home agent context
  | None -> Restore_launch.resume_argv ?strict ~install ~fs ~environ:d.process_env ~home agent context

let stored_of_options (options : Front_config.options) kind =
  match options.error with
  | Some e ->
      Error
        (G7b_error.conflict
           (Printf.sprintf "The stored launch options cannot be read (%s): fix or remove %s" e
              Launch_settings.agent_options_file))
  | None -> Ok (Client_catalogue.saved_options options.stored kind)

let stored_options d kind = stored_of_options (Front_config.call d.config_hub Front_config.Options) kind

let api_new t ~record_folder ~body =
  let d = t.deps in
  let module N = G7b_new.Make (struct
    let client_policy = Client_registry.policy Mesh_clients.registry
    let choose_session = Client_registry.choose_session Mesh_clients.registry
    let managed_reference = Client_registry.managed_reference Mesh_clients.registry

    let expand_user = Mesh_pycompat.expanduser ~environ:d.getenv
    let is_dir p = try Sys.is_directory p with Sys_error _ -> false
    let allows_cwd = allows_cwd d
    let agent_presets () = Client_catalogue.presets (client_catalogue d)

    let preset_command kind = Client_catalogue.command (client_catalogue d) kind

    let resumable () = Client_catalogue.resumable (client_catalogue d)

    let agent_type kind = Option.value (Client_catalogue.agent_type (client_catalogue d) kind) ~default:kind

    let parse_launch_options kind value =
      let enabled = agent_presets () in
      Launch_effects.parse_launch_options ~enabled ~kind (match value with `Null -> None | v -> Some v)

    let stored_options = stored_options d

    let effective_launch kind stored per_launch =
      Client_catalogue.effective_launch (client_catalogue d) kind (stored @ per_launch)

    let new_uuid = uuid4
    let new_session ~extra ~include_created start = t.new_session_with_identity ~extra ~include_created start
    let record_recent_folder cwd = if record_folder then Config_routes.record_recent_folder d.config_routes cwd
  end) in
  N.api_new ~body

type adopt_effects = {
  allows_cwd : string -> bool;
  is_home_directory : string -> bool;
}

let adopt_effects t =
  let module S = Session_env (struct
    let d = t.deps
  end) in
  {
    allows_cwd = S.allows_cwd;
    is_home_directory = S.is_home_directory;
  }
