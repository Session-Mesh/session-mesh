(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

module Stores = Lifecycle_stores

type listing = { hub : Front_state.t; describe : prune:bool -> json list -> json list }

(* asyncio.to_thread: the stores block (flock, fsync) *)
let in_thread f = Eio_unix.run_in_systhread ~label:"lifecycle-store" f
let os_error e = Os_error (Lifecycle_files.repr_error e)

let member key = function
  | `Assoc fields -> ( match List.assoc_opt key fields with Some v -> v | None -> `Null)
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _ -> `Null

(* respawn.usable: the entry's directory exists now *)
let usable (e : Respawn_snapshot.entry) = try Sys.is_directory e.cwd with Sys_error _ -> false

(* --------------------------------------------------------------- board.py *)

type board_error = Not_live | Conflict | Value of string | Storage of string

let storage_unavailable = "Whiteboard storage unavailable"

(* board._number: a finite number as is, anything else null *)
let board_number = function
  | (`Int _ | `Intlit _) as n -> n
  | `Float f as n when Float.is_finite f -> n
  | `Float _ | `Null | `Bool _ | `String _ | `List _ | `Assoc _ -> `Null

(* the store's lock file exists before the store takes it, private, as the board routes create it *)
let private_lock path =
  match Unix.openfile path [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_APPEND; Unix.O_CLOEXEC ] 0o600 with
  | fd -> Unix.close fd
  | exception Unix.Unix_error _ -> ()

(* board._request(op, ...): one frame to the store, its reply judged as Python judges it *)
let board_request conf ~op fields =
  let reply =
    match Board_ids.Store_path.of_string (Filename.concat (Stores.conf_dir_path conf) "board.json") with
    | None -> None
    | Some path -> (
        let frame = Yojson.Safe.to_string (`Assoc ([ ("version", `Int 1); ("op", `String op) ] @ fields)) in
        let in_process frame =
          match
            private_lock (Board_ids.Store_path.lock_file path);
            Board_protocol.handle_file ~path frame
          with
          | Ok text -> Some text
          | Error Board_protocol.Malformed_frame -> None
          | exception (Unix.Unix_error _ | Sys_error _ | Invalid_argument _ | Failure _) -> None
        in
        match Mesh_native_frame.board ~conf_dir:(Stores.conf_dir_path conf) ~in_process frame with
        | None -> None
        | Some text -> (
            match Yojson.Safe.from_string text with
            | `Assoc reply when member "version" (`Assoc reply) = `Int 1 -> Some reply
            | _ -> None
            | exception Yojson.Json_error _ -> None))
  in
  match reply with
  | None -> Error (Storage storage_unavailable)
  | Some reply -> (
      match List.sort String.compare (List.map fst reply) with
      | [ "result"; "version" ] -> Ok (List.assoc "result" reply)
      | [ "error"; "version" ] -> (
          let error = List.assoc "error" reply in
          match (member "kind" error, member "message" error) with
          | `String "not_live", _ -> Error Not_live
          | `String "conflict", _ -> Error Conflict
          | `String "value", `String m -> Error (Value m)
          | `String "storage", `String m -> Error (Storage m)
          | _ -> Error (Storage storage_unavailable))
      | _ -> Error (Storage storage_unavailable))

(* board.remove(name, created) *)
let board_remove conf ~name ~created =
  Result.map ignore
    (board_request conf ~op:"remove" [ ("name", `String name); ("created", board_number created) ])

(* _forget_board: a store that fails (BoardStorageError, ValueError) is logged; BoardNotLive and
   BoardConflict are not caught *)
let forget_board conf name created =
  match in_thread (fun () -> board_remove conf ~name ~created) with
  | Ok () -> Ok ()
  | Error (Storage message | Value message) ->
      Stores.log (Printf.sprintf "whiteboard: board of %s not removed: %s" name message);
      Ok ()
  | Error Not_live -> Error (Crash "BoardNotLive")
  | Error Conflict -> Error (Crash "BoardConflict")

(* a finite created, as the hub keys the signals and the open queue *)
let created_float = function
  | `Int i -> Some (float_of_int i)
  | `Intlit s -> float_of_string_opt s
  | `Float f -> Some f
  | `Null | `Bool _ | `String _ | `List _ | `Assoc _ -> None

(* fsutil.conversation_optional: a reply of another shape is the helper's RuntimeError *)
let conversation conf ~op fields =
  match in_thread (fun () -> Stores.conversation conf ~op fields) with
  | Ok (Stores.Result _ | Stores.Registry_unreadable) -> Ok ()
  | Error text -> Error (Crash ("RuntimeError: " ^ text))
  | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

(* --------------------------------------------------------------- api_kill *)

(* _observe_names(rows, project=False): what the registry records, no alias read back *)
let observe_sessions rows =
  List.map
    (fun row ->
      let agent = match member "agent" row with `Assoc _ as a -> a | _ -> `Assoc [] in
      `Assoc
        [
          ("name", member "name" row);
          ("created", member "created" row);
          ("label", match member "label" row with `String _ as l -> l | _ -> `Null);
          ( "agent",
            `Assoc
              (List.filter_map
                 (fun k -> match member k agent with `String _ as v -> Some (k, v) | _ -> None)
                 [ "type"; "session_id"; "identity_source" ]) );
        ])
    rows

let kill_on (module H : G7b_host.HOST) conf listing ~name ~body =
  let module K = struct
    (* _describe_with_hooks(listed), then _observe_names(described["mesh"], project=False) *)
    let observe_names listed =
      match listing.describe ~prune:true listed with
      | described ->
          conversation conf ~op:"observe"
            [ ("sessions", `List (observe_sessions described)); ("listed", `Bool true); ("project", `Bool false) ]
      | exception (Eio.Cancel.Cancelled _ as e) -> raise e
      | exception e -> Error (Crash ("describe: " ^ Printexc.to_string e))

    let close_conversation name created =
      conversation conf ~op:"close" [ ("name", `String name); ("created", created) ]

    (* the finally of api_kill: respawn.forget_live, _forget_board, the board hint, the opens *)
    let forget_killed name created =
      let* () =
        match in_thread (fun () -> Stores.Respawn.forget_live conf name (Some created)) with
        | () -> Ok ()
        | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)
      in
      Mesh_artifact_lifecycle.remove (Stores.conf_dir_path conf) name created;
      let* () = forget_board conf name created in
      (match created_float created with
      | Some identity ->
          Front_state.call listing.hub (Front_state.Discard_board_signal_of (name, identity));
          List.iter
            (fun family ->
              Front_state.call listing.hub
                (Front_state.Open_discard { family; session = name; identity = Some identity }))
            [ Open_queue.Board; Open_queue.Demo ]
      | None -> ());
      Ok ()

    let not_bound what = Error (Crash ("not bound here: " ^ what))
    let organize_apply _ _ = not_bound "organize.apply"
    let organize_clean v = v
    let rename_folder _ _ = not_bound "respawn.rename_folder"
    let with_organisation_lock f = App_locks.with_lock App_locks.organisation f
  end in
  let module R = G7b_session.Make_routes (H) (K) in
  R.kill ~name ~body

(* ---------------------------------------------------- api_restore_discard *)

(* respawn.lost_entry: the full entry offered under [name], its directory present *)
let lost_entry conf name =
  match in_thread (fun () -> Result.map (fun state -> Respawn_snapshot.lost_entry ~usable state name)
      (Stores.Respawn.current_checked conf)) with
  | Ok entry -> Ok (Option.map Respawn_snapshot.entry_to_json entry)
  | Error `Unreadable -> Error (G7b_error.unavailable "Restore storage is unreadable; the offer is kept. Try again after repairing the storage.")
  | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

let drop_lost conf names ~required =
  match in_thread (fun () -> Stores.Respawn.drop_lost conf names ~required) with
  | Ok () -> Ok ()
  | Error `No_such_offer -> Error (Crash "LookupError: no such offer")
  | Error (`Write_failed e) -> Error (Os_error e)
  | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

(* _purge_board_signal, _purge_board_open *)
let purge_board listing name =
  Front_state.call listing.hub (Front_state.Discard_board_signal name);
  Front_state.call listing.hub
    (Front_state.Open_discard { family = Open_queue.Board; session = name; identity = None })

let with_lock which f =
  match which with
  | `Organisation -> App_locks.with_lock App_locks.organisation f
  | `Restore -> App_locks.with_lock App_locks.restore f

let discard_on (module H : G7b_host.HOST) conf listing ~body =
  let module E = struct
    include H

    type context = unit

    let not_bound what = Error (Crash ("not bound here: " ^ what))

    let lost_entry = lost_entry conf
    let drop_lost = drop_lost conf
    let board_remove name created = forget_board conf name created
    let purge_board = purge_board listing
    let with_lock = with_lock

    let log = Stores.log

    (* the rest of api_restore: not reached by a discard *)
    let monotonic () = Unix.gettimeofday ()
    let wall () = Unix.gettimeofday ()
    let sleep _ = Ok ()
    let sessions () = not_bound "sessions"
    let declared_accounts () = not_bound "declared accounts"
    let resuming_conversations () = []
    let unavailable_pi_profile_offer _ = false
    let restore_identity _ = not_bound "respawn.restore_identity"
    let restore_identity_on_disk _ = not_bound "_restore_identity"
    let by_rank _ = not_bound "respawn.by_rank"
    let offer_mismatch _ _ = not_bound "respawn.offer_mismatch"
    let parse_expected _ = Error "not bound here: respawn.parse_expected"
    let artifact_required _ _ = false
    let pending_watches _ = false
    let organization_untouched _ _ = false
    let artifact_transfer _ _ _ _ = true
    let artifact_remove = Mesh_artifact_lifecycle.remove (Stores.conf_dir_path conf)
    let begin_restoring ?ordinary_resumed:_ ?ordinary_reason:_ ?artifacts_empty_confirmed:_ _ _ _ = not_bound "respawn.begin_restoring"
    let mark_restoring_sent _ _ _ = not_bound "respawn.mark_restoring_sent"
    let mark_restoring_org _ _ _ _ = not_bound "respawn.mark_restoring_org"
    let durable_page_resumes () = false
    let bind_restoring _ _ _ _ _ = not_bound "respawn.bind_restoring"
    let clear_restoring _ _ = not_bound "respawn.clear_restoring"
    let new_nonce () = ""
    let native_profile_mode () = false
    let validate_default_restore ~known_agent:_ ~revision:_ = not_bound "_validate_default_restore"
    let default_root_listable ~known_agent:_ = false
    let verified_restore_context ?empty:_ _ = not_bound "_verified_restore_context"
    let first_interaction _ = "unknown"
    let context_present () = false
    let resume_argv _ _ = not_bound "resume argv"
    let new_session ?before_send:_ _ = not_bound "new_session"
    let transfer_mail _ _ _ = not_bound "agentmail.transfer_incarnation"
    let mail_retention_ended _ = false
    let board_transfer _ _ _ _ = not_bound "board.transfer"
    let board_store_ready _ _ = not_bound "_board_store_ready"
    let organize_view_folders _ = not_bound "organize.view"
    let organize_apply _ _ = not_bound "organize.apply"
  end in
  let module R = G7b_restore.Make (E) in
  R.discard ~body

let kill lifecycle listing ~name ~body =
  kill_on (Front_lifecycle.host lifecycle) (Front_lifecycle.conf_dir lifecycle) listing ~name ~body

let discard lifecycle listing ~body =
  discard_on (Front_lifecycle.host lifecycle) (Front_lifecycle.conf_dir lifecycle) listing ~body
