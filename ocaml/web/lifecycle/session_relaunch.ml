(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

type switch_context =
  account:json -> kind:string -> revision:json -> ?observed:json -> ?source:json -> unit -> json G7b_error.r

type t = {
  deps : Launch_owner.deps;
  launch : Launch_owner.t;
  view : View_accounts.t;
  describe : prune:bool -> json list -> json list;
  conf : Lifecycle_stores.conf_dir;
  switch_context : switch_context;
}

let create ~launch ~view ~describe ~conf_dir ~switch_context =
  { deps = Launch_owner.deps launch; launch; view; describe; conf = Lifecycle_stores.conf_dir conf_dir; switch_context }

let field k j = G7b_py.get_or_null j k
let str = function `String s -> s | other -> G7b_py.to_str other
let monotonic () = Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9
let blocking label f = Eio_unix.run_in_systhread ~label f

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
  if account <> None && known_agent = "pi" && not native then Error (conflict G5_env.pi_unavailable)
  else if G7b_py.truthy revision && not native then Error (conflict "Account profile context changed; restart refused")
  else if switch && native then Error (conflict "Native profile switching is not qualified")
  else if native && account = None && G7b_py.truthy revision then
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
      (t.switch_context ~account:(`String G7b_launch.default_account) ~kind:known_agent ~revision ~observed ~source ())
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
  let unavailable = Error (conflict "Account folder unavailable") in
  let identity role =
    match field role (field "roots" context) with
    | `String path -> (
        match Unix.lstat path with
        | s when s.Unix.st_kind = Unix.S_DIR -> Some (`List [ `Int s.st_dev; `Int s.st_ino ])
        | _ -> None
        | exception Unix.Unix_error _ -> None)
    | _ -> None
  in
  let all roles =
    let found = List.map identity roles in
    if List.for_all Option.is_some found then Ok (`List (List.filter_map Fun.id found)) else unavailable
  in
  match field "backend" context with
  | `String "opencode-v2" -> all [ "config"; "data"; "state"; "cache" ]
  | `String "pi" -> all [ "config"; "history" ]
  | _ -> ( match identity "config" with Some i -> Ok i | None -> unavailable)

let not_wired what = Error (Crash ("not wired natively: " ^ what))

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
  let switch_root_identity context = blocking "relaunch" (fun () -> switch_root_identity context)

  let switch_profile_context ~id ~known_agent ~revision =
    t.switch_context ~account:(`String id) ~kind:known_agent ~revision:(`String revision) ()

  (* accountswitch.default_context(agent, env)["context_revision"] *)
  let default_context_revision ~known_agent env =
    let pairs = match env with `Assoc l -> List.map (fun (k, v) -> (k, str v)) l | _ -> [] in
    match Account_context.default_context known_agent pairs with
    | Ok c -> Ok c.Account_context.context_revision
    | Error _ -> Error `Unbound

  (* [_prepared_launch(known_agent, command, cwd, context)] *)
  let prepared_launch ~known_agent ~command ~cwd context =
    match known_agent with
    | "codex" -> Result.map (fun c -> (c, None, None)) (S.codex_hook_trust command)
    | "pi" ->
        let* runtime = S.pi_runtime context in
        let history = Option.map (fun c -> str (field "history" (field "roots" c))) context in
        Result.map (fun c -> (c, None, None)) (S.pi_command command runtime history)
    | "opencode" -> Result.map (fun (c, notice) -> (c, notice, None)) (S.opencode_command command ~cwd context ~fresh:false)
    | "gemini" -> Result.map (fun c -> (c, None, None)) (S.gemini_command command)
    | "copilot" -> Result.map (fun c -> (c, None, None)) (S.copilot_command command)
    | "vibe" -> Result.map (fun (v : G7b_launch.vibe) -> (v.vibe_command, None, Some v)) (S.prepare_vibe command ~cwd)
    | _ -> Ok (command, None, None)

  let claude_launch_command = S.claude_launch_command

  (* claudewake.clear_socket(CLAUDE_WAKE_DIR, nonce): never raises *)
  let claude_clear_socket ~nonce =
    blocking "relaunch" (fun () ->
        match (nonce, Mesh_wake_types.Abs_path.of_string d.wake_dir) with
        | `String n, Some directory -> (
            match (Mesh_wake_types.Nonce.of_string n, Mesh_wake_types.Dir.check directory) with
            | Some nonce, Some dir -> Mesh_claude_wake.clear_socket dir nonce
            | _ -> ())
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

  let release_hold = function Some h -> blocking "relaunch" (fun () -> Listing_files.release_hold d.files h) | None -> ()
  let keep_hold = function Some h -> blocking "relaunch" (fun () -> Listing_files.keep_hold d.files h) | None -> ()

  (* a native account switch: not wired here (the session-action effects refuse it before any stop) *)
  let save_fence ~request_id:_ _ = not_wired "_save_native_fence"
  let forget_fence ~request_id:_ = ()
  let describe_with_hooks listed = describe_with_hooks t ~prune:false listed
  let proc_start _ = `Int 0
  let process_environment _ = Error (`Failed (Crash "not wired natively: accountswitch.process_environment"))
  let read_opencode_route _ _ = Error (`Failed (Crash "not wired natively: accountswitch.read_opencode_route"))
  let accounts_program _ _ = not_wired "_accounts_program"
  let resume_argv ~kind:_ ~session_id:_ ~original_command:_ _ = not_wired "_resume_argv"
  let pi_runtime c = S.pi_runtime (Some c)
  let pi_command command runtime session_dir = S.pi_command command runtime (Some (str session_dir))
  let opencode_command ~command ~cwd context = S.opencode_command command ~cwd (Some context) ~fresh:false
  let opencode_peer_matches ~identity:_ ~observed:_ ~shell_pid:_ ~unset:_ _ = not_wired "opencode_resume_peer_matches"
  let write_checkpoint ~request_id:_ _ = not_wired "the OpenCode checkpoint"
  let resume_listener ~operation:_ ~conversation:_ ~verify_peer:_ _ = not_wired "opencode_resume_listener"
end

let replace_session t host ?phase ?settings_guard ?settings_binding ~old_name ~old_created ~base ~cwd ~command ~agent
    ~known_agent ~account ~source () =
  let module R = G7b_relaunch.Make (Env (struct
    let t = t
    let host = host
  end)) in
  R.replace_session ?phase ?settings_guard ?settings_binding ~old_name ~old_created ~base ~cwd ~command ~agent
    ~known_agent ~account ~source ()
