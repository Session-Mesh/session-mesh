(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

type switch_context =
  account:json -> kind:string -> revision:json -> ?observed:json -> ?source:json -> ?configuration_only:bool -> unit -> json G7b_error.r

type t = {
  deps : Launch_owner.deps;
  launch : Launch_owner.t;
  view : View_accounts.t;
  describe : prune:bool -> json list -> json list;
  conf : Lifecycle_stores.conf_dir;
  switch_context : switch_context;
  accounts_program : string list -> json -> json G7b_error.r;
}

let create ~launch ~view ~describe ~conf_dir ~switch_context ~accounts_program =
  {
    deps = Launch_owner.deps launch;
    launch;
    view;
    describe;
    conf = Lifecycle_stores.conf_dir conf_dir;
    switch_context;
    accounts_program;
  }

let field k j = G7b_py.get_or_null j k
let str = function `String s -> s | other -> G7b_py.to_str other
let monotonic () = Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9
let blocking label f = Eio_unix.run_in_systhread ~label f

(* the hold is kept or released in the relaunch's finally (G7b_relaunch.settling): shielded from cancellation, as
   Python's synchronous finally, so a cancelled restart (the server stopping) still settles it *)
let settle_hold f = Eio.Cancel.protect (fun () -> blocking "relaunch" f)

let log line =
  print_endline line;
  flush stdout

let describe_with_hooks t ~prune listed =
  match t.describe ~prune listed with
  | rows -> Ok (`Assoc [ ("mesh", `List rows) ])
  | exception (Eio.Cancel.Cancelled _ as e) -> raise e
  | exception G7b_py.Crash m -> Error (Crash m)
  | exception e -> Error (Crash ("describe: " ^ Printexc.to_string e))

(* [_restart_profile_context(source, account, known_agent, switch)] *)
let restart_profile_context t ~source ~account ~known_agent ~switch =
  guard @@ fun () ->
  let revision = field "account_context_revision" (G7b_py.meta source) in
  let native = View_accounts.native_profile_mode t.view in
  let refusal = if account = None then None else
    Client_registry.profile_restart_refusal Mesh_clients.registry ~known_agent ~native in
  let* () = match refusal with Some message -> Error (conflict message) | None -> Ok () in
  if G7b_py.truthy revision && not native && account <> None then Error (conflict "Account profile context changed; restart refused")
  else if switch && native then Error (conflict "Native profile switching is not qualified")
  else if account = None && G7b_py.truthy revision then
    let* described = describe_with_hooks t ~prune:false [ source ] in
    guard @@ fun () ->
    let entry =
      List.find_opt
        (fun item ->
          G7b_py.eq (field "id" item) (field "name" source) && G7b_py.eq (field "created" item) (field "created" source))
        (G7b_py.list_items (field "mesh" described))
    in
    let observed = match entry with Some e when G7b_py.truthy (field "agent" e) -> field "agent" e | Some _ | None -> `Assoc [] in
    Result.map Option.some
      (t.switch_context ~account:(`String G7b_launch.default_account) ~kind:known_agent ~revision ~observed ~source
         ~configuration_only:(not switch) ())
  else if account = None || not native then Ok None
  else if not (G7b_switch.accounts_digest revision) then
    Error (conflict "Account profile context unknown; restart refused")
  else
    Result.map
      (Option.map Launch_owner.launch_context_json)
      (Launch_accounts.profile_launch_context t.deps.accounts ~account ~agent:(Some known_agent)
         ~expected_revision:(match revision with `String r -> Some r | _ -> None))

(* [_switch_root_identity(context)]: the (st_dev, st_ino) of the profile's roots *)
let switch_root_identity context =
  let policy = List.find_map (fun (_, (policy : G7b_launch.profile_policy)) ->
    if field "backend" context = `String policy.backend then Some policy else None)
    (Client_registry.profile_policies Mesh_clients.registry) in
  Client_account.root_identity ~policy context

(* [_native_fence_path(request_id)] *)
let fence_path t ~request_id =
  Filename.concat
    (Filename.concat (Lifecycle_stores.conf_dir_path t.conf) "switch-fences")
    (Digestif.SHA256.(to_hex (digest_string request_id)) ^ ".json")

let fsync_dir dir =
  let fd = Unix.openfile dir [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
  Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> Unix.fsync fd)

(* [_save_native_fence]: fsutil.atomic_create (a private temporary file linked under the name, never over one), then
   the directory synced before the host receives the acquire *)
let save_fence t ~request_id fence =
  let path = fence_path t ~request_id in
  let dir = Filename.dirname path in
  (match Unix.mkdir dir 0o700 with () -> () | exception Unix.Unix_error (Unix.EEXIST, _, _) -> ());
  Unix.chmod dir 0o700;
  let text = Py_json.dumps fence in
  let tmp = Filename.concat dir (Printf.sprintf ".%s.%s" (Filename.basename path) (Launch_owner.uuid4 ())) in
  let fd = Unix.openfile tmp [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ] 0o600 in
  Fun.protect ~finally:(fun () -> try Unix.unlink tmp with Unix.Unix_error _ -> ()) @@ fun () ->
  Fun.protect ~finally:(fun () -> Unix.close fd) (fun () ->
      ignore (Unix.write_substring fd text 0 (String.length text));
      Unix.fsync fd);
  match Unix.link tmp path with
  | () ->
      fsync_dir dir;
      Ok ()
  | exception Unix.Unix_error (Unix.EEXIST, _, _) ->
      Error (conflict "Switch recovery evidence already exists; inspect the session")

(* the verified OpenCode target's checkpoint, beside the fence *)
let checkpoint_path t ~request_id = Filename.remove_extension (fence_path t ~request_id) ^ ".checkpoint"

(* [_forget_native_fence]: the checkpoint, then the fence *)
let forget_fence t ~request_id =
  let path = fence_path t ~request_id in
  List.iter
    (fun p -> try Unix.unlink p with Unix.Unix_error (Unix.ENOENT, _, _) -> ())
    [ Filename.remove_extension path ^ ".checkpoint"; path ]

(* discover.proc_start(pid): the boot time plus the start ticks (USER_HZ 100, as Front_state_effects), 0 when it
   cannot be read. Keep this Linux/Other implementation aligned with the old
   adapter; macOS uses the platform-aware getter used by session discovery. *)
let proc_start_linux pid =
  let read path = try Some (In_channel.with_open_bin path In_channel.input_all) with Sys_error _ -> None in
  match pid with
  | `Int p when p > 0 -> (
      let ticks = Option.bind (read (Printf.sprintf "/proc/%d/stat" p)) (fun t -> Option.bind (Account_context.start_time t) int_of_string_opt) in
      let btime =
        Option.bind (read "/proc/stat") (fun text ->
            List.find_map
              (fun line -> match String.split_on_char ' ' line with "btime" :: v :: _ -> int_of_string_opt v | _ -> None)
              (String.split_on_char '\n' text))
      in
      match (ticks, btime) with Some t, Some b -> `Float (float_of_int b +. (float_of_int t /. 100.)) | _ -> `Int 0)
  | _ -> `Int 0

let proc_start pid =
  match Mesh_platform.platform with
  | Mesh_platform.Macos -> (
      match pid with
      | `Int p when p > 0 ->
          Mesh_agent_discover_fs.start_json (Mesh_agent_discover_fs.proc_start p)
      | _ -> `Int 0)
  | Mesh_platform.Linux | Mesh_platform.Other _ -> proc_start_linux pid


module Env (D : sig
  val t : t
  val host : (module G7b_host.HOST)
end) : G7b_relaunch.ENV with type context = json = struct
  let t = D.t
  let d = t.deps

  include (val D.host)

  module S = Launch_owner.Session_env (struct
    let d = d
  end)

  type context = json

  let monotonic = monotonic
  let wall () = Unix.gettimeofday ()

  let sleep seconds =
    match Eio_unix.sleep seconds with () -> Ok () | exception Eio.Cancel.Cancelled _ -> Error Cancelled

  let context_env = S.context_env
  let context_revision = S.context_revision
  let context_id = S.context_id
  let context_json c = c
  let is_home_directory = S.is_home_directory
  let native_profile_mode () = View_accounts.native_profile_mode t.view
  let new_nonce = S.new_nonce
  let new_fence_id = S.new_nonce
  let restart_profile_context ~source ~account ~known_agent ~switch = restart_profile_context t ~source ~account ~known_agent ~switch

  let profile_launch_context ~account ~known_agent ~revision =
    Result.map ignore (S.profile_launch_context ~account ~known_agent:(Some known_agent) ~revision:(Some revision))

  let account_environment account agent = S.account_environment account (Some agent)
  let default_launch_context agent = Ok (S.default_launch_context agent)
  let switch_root_identity context = blocking "relaunch" (fun () -> switch_root_identity context)

  let switch_profile_context ~id ~known_agent ~revision ?observed ?source () =
    t.switch_context ~account:(`String id) ~kind:known_agent ~revision:(`String revision) ?observed ?source ()

  (* accountswitch.default_context(agent, env)["context_revision"] *)
  let default_context_revision ~known_agent env =
    let pairs = match env with `Assoc l -> List.map (fun (k, v) -> (k, str v)) l | _ -> [] in
    match Account_context.default_context known_agent pairs with
    | Ok c -> Ok c.Account_context.context_revision
    | Error _ -> Error `Unbound

  let client_policy = Client_registry.policy Mesh_clients.registry

  (* [_prepared_launch(known_agent, command, cwd, context)] *)
  let prepared_launch ~known_agent ~command ~cwd context =
    Result.map (fun (p : Client_preparation.prepared) ->
        let hooks = Option.map (fun hooks ->
            { G7b_launch.vibe_command = p.command; hooks = hooks.Client_preparation.id }) p.hooks in
        p.command, Option.join p.notice, hooks)
      (Launch_owner.prepare d ~known_agent ~command ~cwd context ~fresh:false)

  let activate_command ~known_agent ~command ~nonce ~cwd ~account_env =
    let nonce = match nonce with `String nonce -> nonce | _ -> "" in
    S.activate_launch ~known_agent:(Some known_agent) ~command ~nonce ~cwd ~account_env

  (* claudewake.clear_socket(CLAUDE_WAKE_DIR, nonce): never raises *)
  let clear_session ~known_agent ~nonce =
    (match nonce with
     | `String nonce -> (match Client_registry.session_cleanup d.preparations known_agent ~nonce with
         | Some cleanup -> blocking "relaunch" cleanup
         | None -> ())
     | _ -> ());
    Ok ()

  let profile_command command context agent = S.profile_command command context (Some agent)
  let with_account = S.with_account

  (* [_arrangement_of]: None when it cannot be read (logged) *)
  let arrangement_of name created =
    match blocking "relaunch" (fun () -> Lifecycle_stores.Organize.arrangement t.conf ~name ~created) with
    | a -> Ok (Option.map Organize_core.arrangement_to_json a)
    | exception (Eio.Cancel.Cancelled _ as e) -> raise e
    | exception e ->
        log (Printf.sprintf "organisation of %s not read before its restart: %s" name (Printexc.to_string e));
        Ok None

  let organize_carry ~source ~target saved =
    match
      blocking "relaunch" (fun () ->
          Lifecycle_stores.Organize.carry t.conf ~source ~target ~saved:(Option.value saved ~default:`Null))
    with
    | Ok () -> Ok ()
    | Error e -> Error (Os_error e)
    | exception (Eio.Cancel.Cancelled _ as e) -> raise e
    | exception e -> Error (Crash (Printexc.to_string e))

  let new_session start = Launch_owner.new_session t.launch start
  let log = log

  (* the conversation holder across the stop: the identity registry the listing records *)
  type hold = Listing_files.hold option

  let hold_across_stop ~source ~created =
    let stopped =
      `Assoc [ ("name", field "name" source); ("created", field "created" source); ("nonce", field "nonce" (G7b_py.meta source)) ]
    in
    match created with
    | `Int _ | `Float _ -> (
        let created = match created with `Int i -> float_of_int i | `Float f -> f | _ -> 0. in
        match blocking "relaunch" (fun () -> Listing_files.hold_across_stop d.files ~stopped ~created) with
        | Ok h -> Ok h
        | Error e -> Error (Os_error e))
    | _ -> Ok None

  let release_hold = function Some h -> settle_hold (fun () -> Listing_files.release_hold d.files h) | None -> ()
  let keep_hold = function Some h -> settle_hold (fun () -> Listing_files.keep_hold d.files h) | None -> ()

  (* the native switch's fence evidence: [_save_native_fence], [_forget_native_fence] *)
  let save_fence ~request_id fence =
    match blocking "relaunch" (fun () -> save_fence t ~request_id fence) with
    | Ok () -> Ok ()
    | Error e -> Error e
    | exception (Eio.Cancel.Cancelled _ as e) -> raise e
    | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (Os_error (Printexc.to_string e))

  let forget_fence ~request_id =
    match blocking "relaunch" (fun () -> forget_fence t ~request_id) with
    | () -> ()
    | exception (Eio.Cancel.Cancelled _ as e) -> raise e
    | exception e -> log ("switch: fence evidence not removed: " ^ Printexc.to_string e)

  let describe_with_hooks listed = describe_with_hooks t ~prune:false listed
  let proc_start pid = blocking "relaunch" (fun () -> proc_start pid)

  (* _resume_argv({"type", "session_id"[, "argv": shlex.split(original_command)]}, context) *)
  let resume_argv ~kind ~session_id ~original_command context =
    let* argv =
      match original_command with
      | None -> Ok []
      | Some c -> (
          match Launch_shlex.split c with
          | Ok words -> Ok [ ("argv", `List (List.map (fun w -> `String w) words)) ]
          | Error _ -> Error (Crash "ValueError: shlex.split"))
    in
    Launch_owner.resume_argv d
      (`Assoc ([ ("type", `String kind); ("session_id", session_id) ] @ argv))
      context

  (* the OpenCode switch (Session_opencode_effects) *)
  let route_socket = "MESH_OPENCODE_ROUTE_SOCKET"

  let process_environment pid =
    match blocking "relaunch" (fun () -> Session_opencode_effects.process_environment pid ~selected:[ route_socket ]) with
    | Some pair -> Ok pair
    | None -> Error `Unbound

  let read_receipt_route ~known_agent address identity =
    match Mesh_clients.named known_agent with
    | None -> Error `Unbound
    | Some (module Client) ->
        Ok (blocking "relaunch" (fun () ->
          Opencode_transfer_io.read_route ~read:Client.Observation.route address identity))

  (* [_opencode_checkpoint]: _accounts_program("opencode-checkpoint", CONF_DIR / "opencode-lineage", request=...) *)
  let accounts_program name request =
    t.accounts_program [ name; Filename.concat (Lifecycle_stores.conf_dir_path t.conf) "opencode-lineage" ] request

  type resume_runtime = S.resume_runtime
  let prepare_resume_runtime ~known_agent c = S.prepare_resume_runtime ~known_agent (Some c)
  let resume_runtime_command command runtime session_dir = S.resume_runtime_command command runtime (Some (str session_dir))
  let receipt_command ~known_agent ~command ~cwd context =
    Result.map (fun (prepared : Client_preparation.prepared) -> prepared.command, Option.join prepared.notice)
      (Launch_owner.prepare d ~known_agent ~require_lock:true ~command ~cwd (Some context) ~fresh:false)

  let receipt_peer_matches ~known_agent ~identity ~observed ~shell_pid context =
    guard @@ fun () ->
    match Mesh_clients.named known_agent with
    | None -> Ok false
    | Some (module Client) ->
        Ok (blocking "relaunch" (fun () ->
          Client.Account.receipt_peer_matches ~proc:(module Client_proc) ~identity ~observed ~shell_pid ~context))

  (* fsutil.atomic_write(<fence>.checkpoint, json.dumps(evidence), sync_dir=True), shielded: once started, the
     proof is written even when the switch is cancelled *)
  let write_checkpoint ~request_id evidence =
    let path = checkpoint_path t ~request_id in
    match
      Eio.Cancel.protect (fun () ->
          blocking "relaunch" (fun () -> Session_opencode_effects.write_atomic path (Py_json.dumps evidence)))
    with
    | () -> Ok ()
    | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (Os_error (Printexc.to_string e))

  let resume_listener ~operation ~conversation ~verify_peer body =
    Session_opencode_effects.resume_listener ~operation ~conversation ~verify_peer body
end

let replace_session t host ?phase ?switch ?settings_guard ?settings_binding ~old_name ~old_created ~base ~cwd ~command
    ~agent ~known_agent ~account ~source () =
  let module R = G7b_relaunch.Make (Env (struct
    let t = t
    let host = host
  end)) in
  R.replace_session ?phase ?switch ?settings_guard ?settings_binding ~old_name ~old_created ~base ~cwd ~command ~agent
    ~known_agent ~account ~source ()

(* [_recover_opencode_checkpoint(evidence, fence)]: the verified target still runs the carried conversation under the
   target profile; its lineage epoch saved again *)
let recover_opencode_checkpoint t host evidence fence =
  let module R = G7b_relaunch.Make (Env (struct
    let t = t
    let host = host
  end)) in
  guard @@ fun () ->
  let transfer = G7b_py.item evidence "transfer" in
  let* context =
    t.switch_context ~account:(G7b_py.item transfer "to_account") ~kind:"opencode"
      ~revision:(G7b_py.item transfer "target_revision") ()
  in
  let roots = G7b_py.item evidence "roots" in
  let peer = G7b_py.item evidence "peer" in
  let* same = R.receipt_checkpoint_peer ~known_agent:"opencode" peer
    ~shell_pid:(G7b_py.item evidence "shell_pid") context roots in
  if not same then Error (Crash "ValueError: Target foreground process changed")
  else
    let route_socket = "MESH_OPENCODE_ROUTE_SOCKET" in
    match
      blocking "recover" (fun () ->
          Session_opencode_effects.process_environment (G7b_py.item peer "process_pid") ~selected:[ route_socket ])
    with
    | None -> Error (Crash "UnboundDefault: Agent environment is unavailable")
    | Some (values, identity) -> (
        let route =
          blocking "recover" (fun () ->
              Session_opencode_effects.read_route (G7b_py.get_or_null values route_socket) identity)
        in
        let native_id = G7b_py.item evidence "native_id" in
        match route with
        | `List (conversation :: _) when G7b_py.eq identity peer && G7b_py.eq conversation native_id ->
            let creation_receipt =
              match G7b_py.item fence "creation_receipt" with `String r -> r | _ -> raise (G7b_py.Crash "TypeError")
            in
            R.save_opencode_epoch ~creation_receipt transfer native_id
        | _ -> Error (Crash "ValueError: Target conversation changed"))
