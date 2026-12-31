(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let respond ~request (outcome : G7b_body.reply G7b_error.r) =
  match outcome with
  | Ok { G7b_body.status; body; no_store } ->
      Json_api.respond
        (Json_api.json_response
           ?cache_control:(if no_store then Some "no-store" else None)
           status (Py_json.dumps body))
  | Error (G7b_error.Http h) -> (
      let code = G7b_error.code h.status and text = G7b_error.text_of h in
      match h.cls with
      | G7b_error.Json_refusal ->
          (* HTTPBadRequest(text=json.dumps(...), content_type="application/json") *)
          Json_api.respond (Json_api.json_response code text)
      | G7b_error.Plain | G7b_error.Host_not_reached | G7b_error.Host_bad_reply
      | G7b_error.Creation_uncertain | G7b_error.Gemini_settings_refused | G7b_error.Released_stale_interrupt ->
          Json_api.respond (Json_api.text code text))
  | Error
      ( G7b_error.Cancelled | G7b_error.Crash _ | G7b_error.Os_error _
      | G7b_error.Whole_session_only _ | G7b_error.Accounts_unavailable _
      | G7b_error.Switch_undone _ | G7b_error.Recovery_failed _
      | G7b_error.Target_start_unconfirmed _
      | G7b_error.Fence_recovery_required _
      | G7b_error.Account_context_changed ) as e ->
      (match e with
      | Error failure ->
          prerr_endline ("mesh-web: lifecycle handler failed: " ^ G7b_error.message failure)
      | Ok _ -> ());
      Json_api.respond (Json_api.error ~request Json_api.Internal_server_error)

(* the body as aiohttp reads it: at most BODY_MAX, one more byte says it is over *)
let with_body (ctx : Route_handler.context) f =
  match Json_api.read_body ~cap:G7b_body.body_max ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body -> respond ~request:ctx.request (f body.Json_api.bytes)

let organize lifecycle (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  with_body ctx (fun body -> Front_lifecycle.organize lifecycle ~body)

let rebind_offers lifecycle (owner : Auth.browser_owner Auth.request) (ctx : Route_handler.context) =
  respond ~request:ctx.request (Front_lifecycle.restore_rebind_offers lifecycle owner)

let routes lifecycle =
  Route_handler.
    [
      Native (Route_registry.post_api_organize, organize lifecycle);
      Native (Route_registry.get_api_restore_rebind, rebind_offers lifecycle);
    ]

let extra_native ~sw:_ ~env ~config =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  routes
    (Front_lifecycle.create ~clock
       ~pty:(Pty_client.unix ~net config.Front_env.pty_socket)
       ~conf_dir:(Lifecycle_stores.conf_dir config.Front_env.conf_dir))

(* request.match_info["name"]: the decoded path after the route's literal *)
let path_tail ~prefix proof =
  let path = Request_view.path (Auth.view proof) in
  let p = String.length prefix in
  String.sub path p (String.length path - p)

let kill lifecycle listing (owner : Auth.owner Auth.request) (ctx : Route_handler.context) =
  let name = path_tail ~prefix:"/api/kill/" owner in
  with_body ctx (fun body -> Lifecycle_ends.kill lifecycle listing ~name ~body)

let discard lifecycle listing (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  with_body ctx (fun body -> Lifecycle_ends.discard lifecycle listing ~body)

let listing_routes lifecycle listing =
  Route_handler.
    [
      Native (Route_registry.post_api_kill_name, kill lifecycle listing);
      Native (Route_registry.post_api_restore_discard, discard lifecycle listing);
    ]

let lifecycle_of ~env ~config =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  Front_lifecycle.create ~clock
    ~pty:(Pty_client.unix ~net config.Front_env.pty_socket)
    ~conf_dir:(Lifecycle_stores.conf_dir config.Front_env.conf_dir)

let on_listing (o : Front_main.owners) ~sw:_ ~env ~config =
  listing_routes (lifecycle_of ~env ~config) { Lifecycle_ends.hub = o.hub; describe = o.describe }

(* POST /api/new: _record_recent_folder only for the owner's browser (cookie, no Authorization) *)
let api_new owner_launch (owner : Auth.owner Auth.request) (ctx : Route_handler.context) =
  let record_folder =
    match Auth.owner_evidence owner with
    | Auth.Browser_session { authorization_header } -> not authorization_header
    | Auth.Machine_bearer -> false
  in
  with_body ctx (fun body -> Launch_owner.api_new owner_launch ~record_folder ~body)

let launch_routes owner_launch = Route_handler.[ Native (Route_registry.post_api_new, api_new owner_launch) ]

let startup_failure message =
  prerr_endline ("mesh-web: " ^ message);
  exit 2

let launch_deps (o : Front_main.owners) ~env ~config lifecycle =
  let ok = function Ok v -> v | Error m -> startup_failure m in
  let getenv = Mesh_environment.lifecycle_source in
  let process_env =
    List.map
      (fun kv ->
        match String.index_opt kv '=' with
        | Some i -> (String.sub kv 0 i, String.sub kv (i + 1) (String.length kv - i - 1))
        | None -> (kv, ""))
      (Array.to_list (Mesh_environment.snapshot ()))
  in
  let configuration =
    match o.configuration with
    | Some c -> c
    | None -> startup_failure "the launch routes need native_config: they write the runner's recent folders"
  in
  let conf_dir = config.Front_env.conf_dir in
  let master = ok (Front_auth.read_token (Filename.concat conf_dir "token")) in
  let hooks =
    let file = Filename.concat o.install_dir "agent-hooks.json" in
    match Launch_json.decode (In_channel.with_open_bin file In_channel.input_all) with
    | Ok v -> v
    | Error _ -> startup_failure "agent-hooks.json cannot be read"
    | exception Sys_error message -> startup_failure ("agent-hooks.json cannot be read: " ^ message)
  in
  let install =
    match Launch_install.load_from_process ~source_dir:o.install_dir ~hooks with
    | Ok i -> i
    | Error e -> startup_failure (Launch_install.error_message e)
  in
  let abs what p = match Lh_types.Abs_path.of_string p with Some a -> a | None -> startup_failure (what ^ " is not absolute") in
  let home = Mesh_pycompat.expanduser ~environ:getenv "~" in
  let sys =
    Lh_sys.unix ~process_env ~opencode_session_exists:(fun id environ ->
        Mesh_agent_discover.opencode_session_exists ~home ~environ id)
  in
  let lh =
    {
      Lh_types.install;
      conf_dir = abs "MESH_CONF_DIR" conf_dir;
      port =
        (match Lh_types.Port.of_int (Front_env.Port.to_int config.Front_env.port) with
        | Some p -> p
        | None -> startup_failure "port");
      source_dir = abs "the installation" o.install_dir;
      pty_socket = abs "the PTY host socket" config.Front_env.pty_socket;
      linux = View_policy.platform = View_policy.Linux;
      process_env = Lh_types.Env.of_list process_env;
      sys;
    }
  in
  let catalogue =
    match Client_catalogue.default_commands ~registry:Mesh_clients.registry ~install with
    | Ok commands -> commands
    | Error _ -> startup_failure "launch argv contains an invalid argument"
  in
  let installation = { Mesh_work_api.getenv; home = Option.value (getenv "HOME") ~default:"/"; install_dir = o.install_dir } in
  let platform =
    match Mesh_work_api.helper_command installation "mesh-platform" with Ok found -> found | Error `Not_absolute -> None
  in
  let mgr = Eio.Stdenv.process_mgr env and clock = Eio.Stdenv.clock env in
  {
    Launch_owner.host = Front_lifecycle.host lifecycle;
    files = o.files;
    config_hub = o.config_hub;
    accounts =
      Launch_accounts.create ~mgr ~clock ~command:platform ~env:(Mesh_work_api.child_env ~getenv) ~conf_dir
        ~view:o.view_accounts;
    managed = o.accounts;
    config_routes = configuration;
    master;
    lh;
    catalogue;
    getenv;
    process_env;
    preparations = Client_registry.preparations Mesh_clients.registry {
      Client_preparation.helpers = lh;
      clean_env = Codex_wake.clean_env getenv;
      home = Mesh_pycompat.expanduser ~environ:getenv "~";
      resource = (function
        | "pi-extension" -> Some (Filename.concat o.install_dir "pi_mesh_wake.mjs")
        | "claude-wake-directory" -> Some (Claude_poster.wake_directory ~pty_socket:config.Front_env.pty_socket)
        | _ -> None);
      helper = platform;
    };
    platform;
    log = (fun line -> print_endline line; flush stdout);
  }

let launch_owner o ~env ~config lifecycle = Launch_owner.create (launch_deps o ~env ~config lifecycle)

let on_listing_launch (o : Front_main.owners) ~sw:_ ~env ~config =
  let lifecycle = lifecycle_of ~env ~config in
  listing_routes lifecycle { Lifecycle_ends.hub = o.hub; describe = o.describe }
  @ launch_routes (launch_owner o ~env ~config lifecycle)

(* POST /api/restore on the restore owner, beside the kill, the discard and POST /api/new: one launch owner *)
let api_restore owner (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  with_body ctx (fun body -> Restore_owner.restore owner ~body)

let restore_discard owner (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  with_body ctx (fun body -> Restore_owner.discard owner ~body)

(* POST /api/restore/rebind: the owner's browser only (_require_owner_cookie) *)
let restore_rebind owner (proof : Auth.browser_owner Auth.request) (ctx : Route_handler.context) =
  with_body ctx (fun body -> Restore_owner.rebind owner proof ~body)

let restore_routes ?holds (o : Front_main.owners) ~lifecycle ~launch =
  let listing = { Lifecycle_ends.hub = o.hub; describe = o.describe } in
  let owner =
    Restore_owner.create ?holds ~lifecycle ~listing ~launch ~files:o.files ~sessions:o.sessions ~mail:o.mail
      ~has_forge_watches:o.has_forge_watches ~transfer_forge_watches:o.transfer_forge_watches ~view:o.view_accounts ()
  in
  Route_handler.
    [
      Native (Route_registry.post_api_kill_name, kill lifecycle listing);
      Native (Route_registry.post_api_restore_discard, restore_discard owner);
      Native (Route_registry.post_api_restore, api_restore owner);
      Native (Route_registry.post_api_restore_rebind, restore_rebind owner);
    ]
  @ launch_routes launch

let on_listing_restore (o : Front_main.owners) ~sw:_ ~env ~config =
  let lifecycle = lifecycle_of ~env ~config in
  restore_routes o ~lifecycle ~launch:(launch_owner o ~env ~config lifecycle)
