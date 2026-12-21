(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error
module Auth = Mesh_server_auth.Auth
module Session_token = Mesh_server_auth.Session_token
module Db = Session_request_db

type json = Yojson.Safe.t

module type PENDING = sig
  include G7b_switch.ENV

  val control_status : json -> json G7b_error.r
  val launch_options : unit -> string * (string -> string list G7b_error.r)
  val profiles_list : unit -> json option G7b_error.r
  val proc_start : json -> json G7b_error.r
  val recover_opencode_checkpoint : json -> json -> unit G7b_error.r
  val flow_record : json -> unit G7b_error.r
end

let unwired what = Error (Crash ("not wired natively: " ^ what))
let refuse what = raise (G7b_py.Crash ("not wired natively: " ^ what))

module Unwired (H : G7b_host.HOST) : PENDING with type context = json and type lease = unit = struct
  include H

  type context = json
  type lease = unit

  let context_json c = c
  let with_conversation _ _ = refuse "switch profile context"
  let log line = print_endline line
  let platform = "unwired"
  let native_profile_mode () = refuse "_native_profile_mode"
  let describe _ = refuse "_describe_with_hooks"
  let is_dir _ = refuse "os.path.isdir"
  let allows_cwd _ = refuse "LAUNCH_SETTINGS.allows_cwd"
  let agent_enabled _ = refuse "AGENT_PRESETS"
  let stored_options _ = unwired "stored_options"
  let agent_type _ = unwired "launchplan.agent_type"
  let effective_launch _ _ = unwired "effective_launch"
  let resumable _ = refuse "RESUMABLE_AGENT_PRESETS"
  let settings_available ~known_agent:_ = refuse "client settings support"
  let configuration_conversation_required ~known_agent:_ = refuse "client conversation layout"
  let profile_policy ~known_agent:_ = refuse "client profile policy"
  let profile_policies () = refuse "client profile catalogue"
  let new_uuid () = refuse "uuid"
  let client_policy ~known_agent:_ = refuse "client lifecycle policy"
  let choose_session ~known_agent:_ ~new_uuid:_ _ = refuse "client conversation selection"
  let new_session _ = unwired "new_session"
  let restart_profile_context ~source:_ ~account:_ ~known_agent:_ = unwired "_restart_profile_context"
  let conversation_found_in_root ~root:_ ~kind:_ ~sid:_ = unwired "_conversation_found_in_root"
  let resume_argv ?strict:_ _ _ = unwired "_resume_argv"
  let settings_process_binding ~source:_ _ = unwired "_settings_process_binding"
  let settings_program ~mode:_ ~agent:_ ~argv:_ _ = unwired "_session_settings_program"
  let conversation_found ~kind:_ ~sid:_ ~account:_ = unwired "_conversation_found"

  let replace_session ?phase:_ ?switch:_ ?settings_guard:_ ?settings_binding:_ ~old_name:_ ~old_created:_ ~base:_ ~cwd:_
      ~command:_ ~agent:_ ~known_agent:_ ~account:_ ~source:_ () =
    unwired "replace_session"

  let forget_live _ _ = unwired "respawn.forget_live"
  let confirm_operator_restart ~source:_ ~previous:_ = unwired "confirm operator restart"
  let declared_accounts () = unwired "declared_accounts"
  let accounts_projection () = refuse "accounts_projection"
  let account_label _ _ = refuse "account_label"
  let accounts_file_state () = refuse "_ACCOUNTS[file]"
  let accounts_file = ""
  let account_environment _ _ = unwired "account_environment"
  let switch_profile_context ~account:_ ~kind:_ ~revision:_ ?observed:_ ?source:_ () = unwired "_switch_profile_context"
  let validate_switch_binding _ ~source:_ ~from_account:_ ~account:_ = refuse "Requests._switch_binding"
  let native_switch_has_conversation ~kind:_ ~sid:_ _ = unwired "_native_switch_has_conversation"
  let carry_env _ = refuse "_carry_env"
  let work_command _ = refuse "work_command"
  let helper_snapshot ?max_bytes:_ _ = unwired "_carry_helper_snapshot"
  let accounts_program ?program:_ ?timeout:_ ?env:_ ?request:_ _ = unwired "_accounts_program"
  let legacy_switch_begin ~item:_ ~raw:_ = unwired "_legacy_switch_begin"
  let legacy_phase () = refuse "legacy switch phase"
  let legacy_switch_end () ~completed:_ = unwired "_legacy_switch_end"
  let profile_environ _ _ = refuse "_profile_environ"
  let opencode_profiles_idle _ = unwired "_opencode_profiles_idle"
  let opencode_resolved _ = unwired "_opencode_resolved"
  let opencode_version _ _ = unwired "_opencode_version"
  let with_transfer_storage _ = Some (unwired "transfer storage")
  let home = ""
  let work_child_env () = refuse "work_child_env"
  let conf_dir = ""
  let control_status _ = unwired "_session_control_status"
  let launch_options () = refuse "AGENT_OPTIONS_REVISION"
  let profiles_list () = unwired "_profile_run"
  let proc_start _ = unwired "discover.proc_start"
  let recover_opencode_checkpoint _ _ = unwired "_recover_opencode_checkpoint"
  let flow_record _ = unwired "_flow_record"
end

type task = {
  result : json G7b_error.r Eio.Promise.t;
  mutable finished : bool;
  mutable cancel : Eio.Cancel.t option;  (** the task's own cancellation context, once it runs *)
}

type t = {
  sw : Eio.Switch.t;
  sleep : float -> unit;
  conf : Lifecycle_stores.conf_dir;
  store : Db.t;
  host : (module G7b_host.HOST);
  pending : (module PENDING);
  tasks : (string, task) Hashtbl.t;
  recovery_lock : Eio.Mutex.t;
  mutable stopping : bool;
}

exception Stopped

let store t = t.store

let create_on_host ~sw ~sleep ~host ~conf_dir ~store ~pending =
  {
    sw;
    sleep;
    conf = conf_dir;
    store;
    host;
    pending = pending host;
    tasks = Hashtbl.create 8;
    recovery_lock = Eio.Mutex.create ();
    stopping = false;
  }

let create ~sw ~clock ~pty ~conf_dir ~store ~pending =
  let module T = (val Front_lifecycle.host_transport ~clock pty) in
  create_on_host ~sw ~sleep:(Eio.Time.sleep clock) ~host:(module G7b_host.Make (T) : G7b_host.HOST) ~conf_dir ~store
    ~pending

(* the store blocks (SQLite, its file checks): a system thread, as the files of Front_lifecycle *)
let in_thread f =
  match Eio_unix.run_in_systhread ~label:"session-requests" f with
  | v -> Ok v
  | exception Db.Store_failed m -> Error (Crash ("sqlite3: " ^ m))
  | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (Os_error (Lifecycle_files.repr_error e))

let fence_path conf request_id =
  Filename.concat
    (Filename.concat (Lifecycle_stores.conf_dir_path conf) "switch-fences")
    (Digestif.SHA256.(to_hex (digest_string request_id)) ^ ".json")

let retain_terminal conf request_id =
  match Unix.lstat (fence_path conf request_id) with
  | _ -> true
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> false
  | exception Unix.Unix_error (e, _, _) ->
      ignore e;
      print_endline "session requests: retaining terminal result after evidence check failed: PermissionError";
      true

let token_hex n =
  let raw = In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n) in
  String.concat "" (List.init n (fun i -> Printf.sprintf "%02x" (Char.code raw.[i])))

(* the switch effects: the pending ones, on the front's own host and configuration directory *)
let switch_env t =
  let module H = (val t.host) in
  let module P = (val t.pending) in
  (module struct
    include P

    let host = H.host
    let list = H.list
    let conf_dir = Lifecycle_stores.conf_dir_path t.conf
  end : PENDING)

let assign_folder t (module H : G7b_host.HOST) item =
  let source = G7b_py.item item "source" in
  match (G7b_py.get_or_null item "folder", G7b_py.get_or_null source "id") with
  | `String folder, `String name when folder <> "" && Lifecycle_text.clean folder = folder ->
      Eio.Mutex.use_rw ~protect:false App_locks.organisation @@ fun () ->
      let* listed = H.host (G7b_host.op "list" []) in
      if not (G7b_session_actions.valid_listing listed) then Error (unavailable "Invalid session list")
      else
        let* live = Front_lifecycle.live_of listed in
        let created = G7b_py.get_or_null source "created" in
        (match List.assoc_opt name live with
        | Some current when G7b_py.eq current created ->
            let body =
              `Assoc [ ("op", `String "move"); ("id", `String name); ("folder", `String folder); ("expected_created", created) ]
            in
            let* _ =
              in_thread (fun () ->
                  match Lifecycle_stores.Organize.apply t.conf body live with
                  | Error (`Refused e) -> Error (conflict (Organize_core.error_message e))
                  | Error (`Write_failed e) -> Error (Os_error e)
                  | Error (`View_failed _) ->
                      prerr_endline "session actions: folder assignment saved but its final view failed";
                      Ok ()
                  | Ok _ -> Ok ())
              |> Result.join
            in
            let* listed = H.host (G7b_host.op "list" []) in
            if not (G7b_session_actions.valid_listing listed) then Error (unavailable "Invalid session list")
            else
              let* current_live = Front_lifecycle.live_of listed in
              (match List.assoc_opt name current_live with
              | Some current when G7b_py.eq current created ->
                  Ok (`Assoc [ ("id", `String name); ("folder", `String folder) ])
              | Some _ | None -> Error (conflict "Requesting session replaced"))
        | Some _ | None -> Error (conflict "Requesting session replaced"))
  | _ -> Error (bad_request "Invalid session list folder")

(* Run [f] on the incarnation this request launched, under the organisation lock: the
   session list entry must carry the launch nonce, so a replaced session is never touched. *)
let with_new_incarnation (module H : G7b_host.HOST) ~nonce ~id f =
  Eio.Mutex.use_rw ~protect:false App_locks.organisation @@ fun () ->
  let* listed = H.host (G7b_host.op "list" []) in
  if not (G7b_session_actions.valid_listing listed) then Error (unavailable "Invalid session list")
  else
    let matches row =
      G7b_py.item row "name" = `String id
      && G7b_py.get_or_null (G7b_py.item row "meta") "nonce" = `String nonce
    in
    match List.find_opt matches (G7b_py.list_items listed) with
    | None -> Error (conflict "New session incarnation could not be verified")
    | Some row ->
        let* live = Front_lifecycle.live_of listed in
        f ~created:(G7b_py.item row "created") ~live

let session_list_has_folder t folder =
  let* view = in_thread (fun () -> Lifecycle_stores.Organize.view t.conf ~prune:false []) in
  match view with
  | Ok view -> Ok (List.mem folder view.Organize_core.view_folders)
  | Error message -> Error (unavailable message)

(* [Organize_core] refuses a folder that no longer exists: the session then stays where
   it was created, outside any folder, and the caller reports it. *)
let apply_creation_folder t host ~folder ~nonce ~id =
  with_new_incarnation host ~nonce ~id @@ fun ~created ~live ->
  let body =
    `Assoc [ ("op", `String "move"); ("id", `String id); ("folder", `String folder); ("expected_created", created) ]
  in
  in_thread (fun () ->
      match Lifecycle_stores.Organize.apply t.conf body live with
      | Error (`Refused e) -> Error (conflict (Organize_core.error_message e))
      | Error (`Write_failed e) -> Error (Os_error e)
      | Error (`View_failed _) ->
          prerr_endline "session actions: new session placed in its folder but the final view failed";
          Ok ()
      | Ok _ -> Ok ())
  |> Result.join

let apply_creation_title t host ~title ~nonce ~id =
  with_new_incarnation host ~nonce ~id @@ fun ~created ~live ->
  let body =
    `Assoc
      [ ("op", `String "rename"); ("id", `String id); ("label", `String title); ("expected_created", created) ]
  in
  in_thread (fun () ->
      match Lifecycle_stores.Organize.apply t.conf body live with
      | Error (`Refused e) -> Error (conflict (Organize_core.error_message e))
      | Error (`Write_failed e) -> Error (Os_error e)
      | Ok (_, event) | Error (`View_failed (event, _)) ->
          (match event with
          | None -> Ok ()
          | Some (ev : Organize_core.rename_event) ->
              match Lifecycle_stores.conversation t.conf ~op:"rename"
                  [ ("name", `String ev.r_name); ("created", ev.r_created); ("old", ev.r_old); ("new", `String ev.r_new) ] with
              | Ok (Lifecycle_stores.Result _) -> Ok ()
              | Ok Lifecycle_stores.Registry_unreadable | Error _ ->
                  Error (unavailable "Conversation name registry unavailable")))
  |> Result.join

(* [_run_session_action_once] on the store, the host and the pending execution *)
let run_once t request_id =
  let module H = (val t.host) in
  let module S = (val switch_env t) in
  let module W = G7b_switch.Make (S) in
  let module X = struct
    include H

    type executing = json

    let executing_json j = j
    let begin_execution id = in_thread (fun () -> Db.begin_execution t.store id)
    let status id = Result.map (Option.value ~default:`Null) (in_thread (fun () -> Db.status t.store id))

    let finish id (f : G7b_session_actions.finish) =
      let persist () =
        match f with
        | Done result -> Db.finish t.store id ~result:(Some result) ~error:None ~detail:[]
        | Failed { error; detail } ->
            let detail = match detail with Some (`Assoc l) -> l | Some _ | None -> [] in
            Db.finish t.store id ~result:None ~error:(Some error) ~detail
        | Execution_unknown error -> Db.finish_unknown t.store id ~error
      in
      Result.map (Option.value ~default:`Null) (in_thread persist)

    let new_nonce () = token_hex 16
    let execute item ~create_nonce =
      if G7b_py.get_or_null item "action" = `String "assign_folder" then assign_folder t (module H) item
      else
        let text key = match G7b_py.get_or_null item key with `String s -> Some s | _ -> None in
        let is_create = G7b_py.get_or_null item "action" = `String "create" in
        let title = if is_create then text "title" else None in
        let folder = if is_create then text "folder" else None in
        (* The owner approved this folder: never launch into the list when it has gone. *)
        let* () =
          match folder with
          | None -> Ok ()
          | Some folder ->
              let* present = session_list_has_folder t folder in
              if present then Ok () else Error (conflict ("Session list folder no longer exists: " ^ folder))
        in
        let* result = W.execute item ~create_nonce in
        match (create_nonce, result, G7b_py.get_or_null result "id") with
        | Some nonce, `Assoc fields, `String id when title <> None || folder <> None ->
            let title_error = ("title_error", `String "Session started, but its display title could not be confirmed") in
            let folder_error =
              ("folder_error", `String "Session started, but it could not be placed in its session list folder")
            in
            let step requested error apply =
              match requested with None -> None | Some value -> Some (error, fun () -> apply value)
            in
            let steps =
              List.filter_map Fun.id
                [
                  step title title_error (fun title ->
                      Result.map (fun () -> ("title", `String title))
                        (apply_creation_title t (module H) ~title ~nonce ~id));
                  step folder folder_error (fun folder ->
                      Result.map (fun () -> ("folder", `String folder))
                        (apply_creation_folder t (module H) ~folder ~nonce ~id));
                ]
            in
            let recorded =
              in_thread (fun () -> Db.record_launch_receipt t.store request_id (`Assoc (fields @ List.map fst steps)))
            in
            (* The host has already launched the session. Even if the intermediate
               receipt write fails, give the terminal transaction the known id. *)
            let details =
              match recorded with
              | Ok true -> List.map (fun (error, apply) -> match apply () with Ok detail -> detail | Error _ -> error) steps
              | Ok false | Error _ -> List.map fst steps
            in
            Ok (`Assoc (fields @ details))
        | _ -> Ok result
    let flow_record = S.flow_record
    let log line = print_endline line
  end in
  let module R = G7b_session_actions.Make (X) in
  R.run_once request_id



let stopped_error = Crash "the server is stopping: the request was not run"

(* [_schedule_session_action]: one task per id, owned by the server, never by a request. Each task runs in a
   cancellation context of its own, which {!stop} cancels: [stop_session_actions]'s task.cancel(). *)
let schedule_task t request_id =
  match Hashtbl.find_opt t.tasks request_id with
  | Some task when not task.finished -> task
  | Some _ | None when t.stopping ->
      (* after stop: nothing new runs; an approved row stays approved for the next start *)
      { result = Eio.Promise.create_resolved (Error stopped_error); finished = true; cancel = None }
  | Some _ | None ->
      let result, resolve = Eio.Promise.create () in
      let task = { result; finished = false; cancel = None } in
      Hashtbl.replace t.tasks request_id task;
      Eio.Fiber.fork ~sw:t.sw (fun () ->
          let outcome =
            match
              Eio.Cancel.sub (fun cc ->
                  task.cancel <- Some cc;
                  if t.stopping then Eio.Cancel.cancel cc Stopped;
                  run_once t request_id)
            with
            | outcome -> outcome
            | exception (Eio.Cancel.Cancelled _ | Fun.Finally_raised (Eio.Cancel.Cancelled _)) when t.stopping ->
                (* server.py re-raises CancelledError: the row stays durable as it is (executing once begun),
                   finish is never reached, and the next open's barrier reports it execution_unknown *)
                print_endline ("session actions: " ^ request_id ^ " cancelled at shutdown");
                Error stopped_error
            | exception e -> Error (Crash (Printexc.to_string e))
          in
          task.finished <- true;
          (match Hashtbl.find_opt t.tasks request_id with
          | Some current when current == task -> Hashtbl.remove t.tasks request_id
          | Some _ | None -> ());
          Eio.Promise.resolve resolve outcome);
      task

let run_scheduled t id = Eio.Promise.await (schedule_task t id).result

let start t =
  match in_thread (fun () -> Db.approved t.store) with
  | Ok rows ->
      List.iter
        (fun item -> match G7b_py.get_or_null item "id" with `String id -> ignore (schedule_task t id) | _ -> ())
        rows;
      Ok ()
  | Error e -> Error ("session actions: approved requests unreadable: " ^ G7b_error.message e)

(* [stop_session_actions]: cancel every task, then wait for each to end. A task waiting on a system thread (a
   store statement) ends when that statement returns. *)
let stop t =
  t.stopping <- true;
  let running = Hashtbl.fold (fun _ task acc -> if task.finished then acc else task :: acc) t.tasks [] in
  List.iter (fun task -> Option.iter (fun cc -> Eio.Cancel.cancel cc Stopped) task.cancel) running;
  List.iter (fun task -> ignore (Eio.Promise.await task.result)) running

type owner = Auth.owner Auth.request
type browser = Auth.browser_owner Auth.request
type agent = Auth.agent Auth.request

(* who the route's guard proved the caller to be *)
type caller = Agent_caller of agent | Owner_caller of owner | Browser_caller of browser * bool

let session_notice raw =
  match G7b_py.get_or_null (G7b_py.meta raw) "notice" with
  | `String code -> Option.is_some (Client_registry.notice_message Mesh_clients.registry ~code)
  | _ -> false

let agent_mail_live listed =
  if not (G7b_session_actions.valid_listing listed) then Error (unavailable "Invalid session list")
  else
    guard @@ fun () ->
    Ok
      (List.filter_map
         (fun item ->
           let meta = G7b_py.item item "meta" in
           let agent =
             match G7b_py.get_or_null meta "known_agent" with a when G7b_py.truthy a -> a | _ -> G7b_py.get_or_null meta "agent"
           in
           match agent with
           | `String a when Client_registry.known Mesh_clients.registry a && not (session_notice item) ->
               Some (`Assoc [ ("id", G7b_py.item item "name"); ("created", G7b_py.item item "created"); ("agent", agent) ])
           | _ -> None)
         (G7b_py.list_items listed))

type proof = Owner_proof of owner | Browser_proof of browser

(* [_agent_mail_context]: the live agent identity of the token's session, read on the host's list *)
let agent_source t (proof : agent) =
  let module H = (val t.host) in
  let live = Auth.agent_session proof in
  let* listed = H.host (G7b_host.op "list" []) in
  let* identities = agent_mail_live listed in
  let name = `String (Session_token.Session_name.to_string (Session_token.live_session live)) in
  let created = `Float (Session_token.live_created live) in
  match
    List.find_opt
      (fun i -> G7b_py.eq (G7b_py.item i "id") name && G7b_py.eq (G7b_py.item i "created") created)
      identities
  with
  | Some source -> Ok (live, source)
  | None -> Error (forbidden "Only agent sessions can use messaging")

let list t =
  let module H = (val t.host) in
  H.list ()

(* [_assert_opencode_recovery_target_gone]: the checkpoint's target process is gone, or /proc shows another
   process under its pid; every other outcome (no checkpoint, a malformed one, an unreadable /proc, the same
   process) is the ValueError or OSError the route refuses *)
let assert_target_gone evidence =
  let refuse m = Error (Crash ("ValueError: " ^ m)) in
  match evidence with
  | None -> refuse "No verified OpenCode target"
  | Some evidence -> (
      guard @@ fun () ->
      let peer = G7b_py.item evidence "peer" in
      let pid = G7b_py.item peer "process_pid" and started = G7b_py.item peer "process_start" in
      let digits s = s <> "" && String.for_all (fun c -> c >= '0' && c <= '9') s in
      match (pid, started) with
      | `Int pid, `String started when pid > 0 && digits started -> (
          match In_channel.with_open_bin (Printf.sprintf "/proc/%d/stat" pid) In_channel.input_all with
          | exception Sys_error _ when not (Sys.file_exists (Printf.sprintf "/proc/%d" pid)) -> Ok ()
          | exception Sys_error m -> Error (Os_error m)
          | text -> (
              match String.rindex_opt text ')' with
              | None -> refuse "Invalid OpenCode process observation"
              | Some i ->
                  let fields =
                    String.sub text (i + 1) (String.length text - i - 1)
                    |> String.split_on_char ' '
                    |> List.concat_map (String.split_on_char '\n')
                    |> List.filter (fun f -> f <> "")
                  in
                  match List.nth_opt fields 19 with
                  | Some start when digits start && start <> started -> Ok ()
                  | Some _ | None -> refuse "OpenCode target may still be live"))
      | _ -> refuse "Invalid OpenCode target incarnation")

(* fsutil.read_bounded(path, 4096): a longer file is None and text that is not UTF-8 a ValueError,
   which the callers refuse as they refuse an unreadable file *)
let read_bounded path =
  match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Error `Missing
  | exception Unix.Unix_error _ -> Error `Error
  | fd ->
      Fun.protect
        ~finally:(fun () -> Unix.close fd)
        (fun () ->
          let buf = Bytes.create 4097 in
          let rec fill n =
            if n = 4097 then n
            else match Unix.read fd buf n (4097 - n) with 0 -> n | k -> fill (n + k)
          in
          match fill 0 with
          | exception Unix.Unix_error _ -> Error `Error
          | n ->
              let text = Bytes.sub_string buf 0 n in
              if n > 4096 || not (String.is_valid_utf_8 text) then Error `Error else Ok text)

module Env (C : sig
  val t : t
  val caller : caller
end)
() : G7b_action_routes.ENV with type owner = proof = struct
  let t = C.t

  module H = (val t.host)
  module S = (val switch_env t)
  include S

  type owner = proof
  type agent = Session_token.live
  type claim = Db.claim

  let agent_context _ =
    match C.caller with
    | Agent_caller proof -> agent_source t proof
    | Owner_caller _ | Browser_caller _ -> Error (forbidden "Only agent sessions can use messaging")

  (* [_require_owner_cookie]: the guard of [Auth.Owner_browser] refused any [Authorization] header and a
     missing cookie before the handler; only its proof answers here, any other caller is a failure *)
  let owner_cookie _ =
    match C.caller with
    | Browser_caller (proof, _) -> Ok (Browser_proof proof)
    | Agent_caller _ | Owner_caller _ -> Error (Crash "owner cookie required without the browser's proof")

  let same_origin _ = match C.caller with Browser_caller (_, same) -> same | Agent_caller _ | Owner_caller _ -> false
  let control_status = S.control_status

  (* the store asks only of the body's preset and the source's agent: both are answered here, in the fiber (the
     launch settings are the configuration owner's, which answers there), before the store's system thread *)
  let create ~source body ~current_account ~conversation ~switch_binding ~unique_active_switch =
    let preset =
      if G7b_py.get_or_null body "action" = `String "allow_yolo" then `String "codex-yolo"
      else G7b_py.get_or_null body "preset"
    in
    let asked =
      List.filter_map
        (function `String s -> Some s | _ -> None)
        [ preset; G7b_py.get_or_null source "agent" ]
    in
    let enabled = List.filter S.agent_enabled asked and resumable = List.filter S.resumable asked in
    let yolo_options =
      if t.stopping || G7b_py.get_or_null body "preset" <> `String "codex-yolo" then None
      else
        let revision, options = S.launch_options () in
        Result.to_option (Result.map (fun values -> (revision, values)) (options "codex-yolo"))
    in
    in_thread (fun () ->
        let folder_exists =
          match (G7b_py.get_or_null body "action", G7b_py.get_or_null body "folder") with
          | `String ("assign_folder" | "create"), `String folder when folder <> "" && Lifecycle_text.clean folder = folder ->
              (match Lifecycle_stores.Organize.view t.conf ~prune:false [] with
              | Ok view -> List.mem folder view.view_folders
              | Error message -> raise (Db.Store_failed message))
          | _ -> true
        in
        if not folder_exists then Error "Unknown session list folder"
        else Db.create t.store ~source body ~enabled_agent:(fun p -> List.mem p enabled)
          ~resumable:(fun a -> List.mem a resumable) ?current_account
          ?conversation:(match conversation with Some (`String c) -> Some c | Some _ | None -> None)
          ?switch_binding ?yolo_options ~unique_active_switch ())

  let own id source = in_thread (fun () -> Db.own t.store id source)
  let approve_operator_restart source =
    if t.stopping then Error (unavailable "Server is stopping")
    else
      let eligible = S.resumable (G7b_py.to_str (G7b_py.item source "agent")) in
      in_thread (fun () -> Db.approve_operator_restart t.store ~source ~resumable:(fun _ -> eligible))

  let status id = in_thread (fun () -> Db.status t.store id)

  let existing_decision id ~approve ~claim_nonce =
    in_thread (fun () -> Db.existing_decision t.store id ~approve ~claim_nonce)

  (* no approval is written once the server stops: its execution would not be scheduled until the next start *)
  let decide id ~approve ~claim_nonce ~approved_options ~options_revision =
    if t.stopping then Error (unavailable "Server is stopping")
    else
      Result.map Result.ok
        (in_thread (fun () -> Db.decide t.store id ~approve ~claim_nonce ~approved_options ~options_revision))

  let claim id ~tab_nonce ~claim_nonce = in_thread (fun () -> Db.claim t.store id ~tab_nonce ~claim_nonce)
  let claim_json = Db.claim_json

  let decide_claimed id (c : claim) =
    Result.map (Result.map Result.to_option)
      (decide id ~approve:true ~claim_nonce:c.claim_nonce ~approved_options:None ~options_revision:`Null)

  let new_token () = token_hex 16
  let launch_options = S.launch_options
  let schedule id = ignore (schedule_task t id)
  let run_scheduled id = Eio.Promise.await (schedule_task t id).result
  let task_running id = match Hashtbl.find_opt t.tasks id with Some task -> not task.finished | None -> false

  let task_running_hashed h =
    Hashtbl.fold
      (fun key task found -> found || ((not task.finished) && Digestif.SHA256.(to_hex (digest_string key)) = h))
      t.tasks false

  (* the body ends under the lock even when the caller goes away; the caller then sees its cancellation *)
  let with_recovery_lock f =
    Eio.Mutex.lock t.recovery_lock;
    Fun.protect ~finally:(fun () -> Eio.Mutex.unlock t.recovery_lock) (fun () -> Eio.Cancel.protect f)

  let read_bounded path = Ok (Eio_unix.run_in_systhread ~label:"fence-evidence" (fun () -> read_bounded path))

  let unlink (_ : G7b_action_routes.Released.t) path =
    in_thread (fun () -> try Unix.unlink path with Unix.Unix_error (Unix.ENOENT, _, _) -> ())

  let proc_start = S.proc_start
  let profiles_list = S.profiles_list
  let assert_target_gone = assert_target_gone

  (* [_recover_opencode_checkpoint]: nothing to repair without a checkpoint *)
  let recover_opencode_checkpoint evidence fence =
    match evidence with None -> Ok () | Some evidence -> S.recover_opencode_checkpoint evidence fence

  let sleep d =
    t.sleep d;
    Ok ()
end

module type ROUTES = sig
    val request : G7b_action_routes.request -> G7b_body.reply G7b_error.r
    val decision : proof -> G7b_action_routes.request -> G7b_body.reply G7b_error.r
    val claim : proof -> G7b_action_routes.request -> G7b_body.reply G7b_error.r
    val recover_fence : proof -> G7b_action_routes.request -> G7b_body.reply G7b_error.r
    val operator_switch : G7b_action_routes.request -> G7b_body.reply G7b_error.r
    val operator_restart : G7b_action_routes.request -> G7b_body.reply G7b_error.r
    val operator_switch_status : G7b_action_routes.request -> G7b_body.reply G7b_error.r
end

let routes t caller =
  let module E =
    Env
      (struct
        let t = t
        let caller = caller
      end)
      ()
  in
  (module G7b_action_routes.Make (E) : ROUTES)

let request t agent r =
  let module R = (val routes t (Agent_caller agent)) in
  R.request r

let claim t owner r =
  let module R = (val routes t (Owner_caller owner)) in
  R.claim (Owner_proof owner) r

let decision t owner r =
  let module R = (val routes t (Owner_caller owner)) in
  R.decision (Owner_proof owner) r

let recover_fence t owner r =
  let module R = (val routes t (Owner_caller owner)) in
  R.recover_fence (Owner_proof owner) r

let operator_switch t browser ~same_origin r =
  let module R = (val routes t (Browser_caller (browser, same_origin))) in
  R.operator_switch r

let operator_restart t browser ~same_origin r =
  let module R = (val routes t (Browser_caller (browser, same_origin))) in
  R.operator_restart r

let operator_switch_status t browser ~same_origin r =
  let module R = (val routes t (Browser_caller (browser, same_origin))) in
  R.operator_switch_status r
