(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* POST /api/restore: G7b_restore.ENV on the front's effects. *)

open G7b_error

type json = Yojson.Safe.t

module Stores = Lifecycle_stores

type t = {
  lifecycle : Front_lifecycle.t;
  listing : Lifecycle_ends.listing;
  launch : Launch_owner.t;
  files : Listing_files.t;
  sessions : unit -> Front_state.listing;
  mail : Mesh_agent_mail.t;
  has_forge_watches : Mesh_mail_ids.Identity.t -> bool;
  transfer_forge_watches :
    old_:Mesh_mail_ids.Identity.t -> new_:Mesh_mail_ids.Identity.t ->
    (unit, Mesh_watch_store.error) result;
  view : View_accounts.t;
  resuming_conversations : unit -> string list;
  state : G7b_restore.State.t;
}

let create ?holds ~lifecycle ~listing ~launch ~files ~sessions ~mail ~has_forge_watches ~transfer_forge_watches ~view () =
  {
    lifecycle;
    listing;
    launch;
    files;
    sessions;
    mail;
    has_forge_watches;
    transfer_forge_watches;
    view;
    resuming_conversations =
      (match holds with Some h -> fun () -> Conversation_holds.resuming h | None -> fun () -> []);
    state =
      (match holds with
      | Some h ->
          G7b_restore.State.create
            ~recent:{ G7b_restore.State.recent = (fun () -> Conversation_holds.recent h); remember = Conversation_holds.remember h }
            ()
      | None -> G7b_restore.State.create ());
  }

let in_thread f = Eio_unix.run_in_systhread ~label:"restore" f
let os_error e = Os_error (Lifecycle_files.repr_error e)

let monotonic () = Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9

let random_hex n =
  let raw = In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n) in
  String.concat "" (List.map (fun c -> Printf.sprintf "%02x" (Char.code c)) (List.of_seq (String.to_seq raw)))

let reason_text = function `Contested -> "contested" | `Unknown -> "unknown"

(* the snapshot's checked entry of a JSON entry G7b passes back *)
let entry_of json =
  match Respawn_snapshot.valid_entry json with
  | Some e -> Ok e
  | None -> Error (Crash "ValueError: not a recovery entry")

(* the offer (name, created) of the snapshot, as it is now *)
let offer conf name created =
  match Stores.Respawn.current_checked conf with
  | Error `Unreadable -> Error (G7b_error.unavailable "Restore storage is unreadable; the offer is kept. Try again after repairing the storage.")
  | Ok state -> Ok (List.find_opt
      (fun (e : Respawn_snapshot.entry) -> (e.name :> string) = name && G7b_py.eq e.created created)
      state.Respawn_snapshot.lost)

(* respawn._set_marker: LookupError (no such offer) and OSError are the caught failures *)
let no_offer = Os_error "LookupError('no such offer')"

let marker_error = function `No_such_offer -> no_offer | `Write_failed e -> Os_error e

let board_failure = function
  | Lifecycle_ends.Not_live -> Crash "BoardNotLive"
  | Lifecycle_ends.Conflict -> Crash "BoardConflict"
  | Lifecycle_ends.Value m -> Crash ("ValueError: " ^ m)
  | Lifecycle_ends.Storage m -> Crash ("BoardStorageError: " ^ m)

(* the 400 Front_lifecycle.organize_apply makes of organize.apply's ValueError *)
let value_error = function
  | Http { status; _ } -> status = Bad_request
  | Cancelled | Crash _ | Os_error _ | Whole_session_only _ | Accounts_unavailable _ | Switch_undone _
  | Recovery_failed _ | Target_start_unconfirmed _ | Fence_recovery_required _ | Account_context_changed ->
      false

module Env (D : sig
  val t : t
end) : G7b_restore.ENV with type context = json = struct
  let t = D.t
  let conf = Front_lifecycle.conf_dir t.lifecycle
  let deps = Launch_owner.deps t.launch

  include (val Front_lifecycle.host t.lifecycle)

  type context = json

  let monotonic = monotonic
  let wall () = Unix.gettimeofday ()

  let sleep seconds =
    Eio_unix.sleep seconds;
    Ok ()

  let log line =
    print_endline line;
    flush stdout

  let environ = deps.process_env

  (* discover.HOME: os.path.expanduser("~") *)
  let home () = Mesh_pycompat.expanduser ~environ:deps.getenv "~"

  (* _native_profile_mode(): os.path.lexists of backend-profiles.json or backend-profiles.migrated *)
  let native_profile_mode () = View_accounts.native_profile_mode t.view

  (* account_folder(account, kind): the last reading of the aliases, no refresh; read in the fiber (the
     configuration owner answers there), used in the system thread *)
  let account_folder () =
    let accounts = View_accounts.accounts t.view in
    fun ~account ~kind ->
    Option.map
      (fun (f : G5_ids.Folder.t) -> (f :> string))
      (G5_aliases.account_folder
         { G5_aliases.accounts = accounts.Front_config.declared; launch_profiles = accounts.launch_profiles }
         ~account ~kind)

  let profile ~account ~agent ~revision =
    Result.map
      (Option.map Launch_owner.launch_context_json)
      (Launch_accounts.profile_launch_context deps.accounts ~account:(Some account) ~agent:(Some agent)
         ~expected_revision:(Some revision))

  (* sessions(organisation_lock=...): {"mesh": [...], "external": [...]} of one round, which records the
     snapshot *)
  let sessions () =
    match t.sessions () with
    | listing ->
        Ok
          (`Assoc
            [
              ("mesh", `List listing.Front_state.rows);
              ("external", match List.assoc_opt "external" listing.top with Some e -> e | None -> `List []);
            ])
    | exception (Eio.Cancel.Cancelled _ as e) -> raise e
    | exception e -> Error (Crash ("sessions: " ^ Printexc.to_string e))

  let declared_accounts () =
    ignore (Launch_accounts.declared deps.accounts);
    Ok ()

  let resuming_conversations = t.resuming_conversations
  let lost_entry = Lifecycle_ends.lost_entry conf
  let unavailable_pi_profile_offer = Restore_launch.unavailable_pi_profile_offer

  (* respawn.restore_identity: the identity registry's conversation first *)
  let registry_identity entry =
    let* e = entry_of entry in
    match in_thread (fun () -> Respawn_snapshot.resolved_identity (Listing_files.identities t.files) e) with
    | resolved, reason -> Ok (Respawn_snapshot.entry_to_json resolved, Option.map reason_text reason)
    | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

  let restore_identity = registry_identity

  (* _restore_identity: then the conversation looked for on disk *)
  let restore_identity_on_disk entry =
    let* resolved = registry_identity entry in
    let account_folder = account_folder () in
    Ok
      (in_thread (fun () ->
           Restore_launch.restore_identity_on_disk ~environ ~home:(home ()) ~account_folder resolved))

  let by_rank names =
    match in_thread (fun () -> Respawn_snapshot.by_rank (Stores.Respawn.current conf) names) with
    | ranked -> Ok ranked
    | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

  let drop_lost = Lifecycle_ends.drop_lost conf

  let parse_expected json =
    match Respawn_snapshot.parse_expected json with
    | Ok e -> Ok (Respawn_snapshot.expected_to_json e)
    | Error e -> Error (Respawn_snapshot.expected_error_message e)

  let offer_mismatch entry expected =
    let* e = entry_of entry in
    match Respawn_snapshot.parse_expected expected with
    | Ok x -> Ok (Respawn_snapshot.offer_mismatch e x)
    | Error _ -> Error (Crash "ValueError: not an expected offer")

  (* the three intent writes, on the offer (name, created) as the snapshot holds it now (under the
     restore lock: nothing else moves it) *)
  let transition name created f =
    match
      in_thread (fun () ->
          match offer conf name created with
          | Error e -> Error e
          | Ok None -> Error no_offer
          | Ok (Some e) -> f (Respawn_snapshot.Restore.classify e))
    with
    | r -> r
    | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

  let nonce_of n =
    match Respawn_snapshot.Nonce.of_string n with Some n -> Ok n | None -> Error (Crash "ValueError: nonce")

  let begin_restoring ?ordinary_resumed ?ordinary_reason ?artifacts_empty_confirmed name created nonce =
    let* nonce = nonce_of nonce in
    transition name created (function
      | Respawn_snapshot.Restore.Unmarked o ->
          Result.map ignore (Result.map_error marker_error (Stores.Respawn.begin_restoring ?ordinary_resumed ?ordinary_reason ?artifacts_empty_confirmed conf o nonce))
      | Respawn_snapshot.Restore.Intent _ | Respawn_snapshot.Restore.Bound _ ->
          (* G7b begins only an unmarked offer, under the restore lock *)
          Error (Crash "an offer already marked"))

  let bind_restoring name created nonce target session_created =
    let* nonce = nonce_of nonce in
    let* target_name = match Respawn_snapshot.Name.of_string target with
      | Some target -> Ok target | None -> Error (Crash "ValueError: target name") in
    transition name created (function
      | Respawn_snapshot.Restore.Intent o when Respawn_snapshot.Restore.intent_nonce o = nonce ->
          Result.map ignore
            (Result.map_error marker_error (Stores.Respawn.bind_restoring ~target_name conf o ~created:session_created))
      | Respawn_snapshot.Restore.Bound o when Respawn_snapshot.Restore.bound_nonce o = nonce ->
          let entry = Respawn_snapshot.Restore.entry o in
          (match entry.restoring with
          | Some marker when G7b_py.eq (Option.value ~default:`Null marker.marker_created) session_created
              && Option.fold ~none:true ~some:(( = ) target_name) marker.target_name ->
              Result.map ignore (Result.map_error marker_error (Stores.Respawn.bind_restoring_target conf o target_name))
          | Some _ | None -> Error (Crash "bound target changed"))
      | Respawn_snapshot.Restore.Unmarked _ | Respawn_snapshot.Restore.Intent _ | Respawn_snapshot.Restore.Bound _ ->
          Error (Crash "an offer without an unbound intent"))

  let mark_restoring_sent name created nonce =
    let* nonce = nonce_of nonce in
    transition name created (function
      | Respawn_snapshot.Restore.Intent o when Respawn_snapshot.Restore.intent_nonce o = nonce ->
          Result.map ignore (Result.map_error marker_error (Stores.Respawn.mark_restoring_sent conf o))
      | Respawn_snapshot.Restore.Unmarked _ | Respawn_snapshot.Restore.Intent _
      | Respawn_snapshot.Restore.Bound _ -> Error (Crash "an offer without the expected unbound intent"))

  let mark_restoring_org name created nonce state =
    let* nonce = nonce_of nonce in
    transition name created (function
      | Respawn_snapshot.Restore.Bound o when Respawn_snapshot.Restore.bound_nonce o = nonce ->
          Result.map ignore (Result.map_error marker_error (Stores.Respawn.mark_restoring_org conf o state))
      | Respawn_snapshot.Restore.Unmarked _ | Respawn_snapshot.Restore.Intent _
      | Respawn_snapshot.Restore.Bound _ -> Error (Crash "an offer without the expected bound intent"))

  let durable_page_resumes () = true

  let clear_restoring name created =
    transition name created (function
      | Respawn_snapshot.Restore.Intent o ->
          Result.map_error marker_error (Stores.Respawn.withdraw_restoring conf o)
      | Respawn_snapshot.Restore.Unmarked _ -> Ok ()
      | Respawn_snapshot.Restore.Bound _ -> Error (Crash "a bound intent is never withdrawn"))

  (* sessiontoken.new_nonce *)
  let new_nonce () = random_hex 16

  let native_profile_mode = native_profile_mode

  let validate_default_restore ~known_agent ~revision =
    Launch_effects.validate_default_restore ~environ ~known_agent:(Some known_agent)
      ~revision:(match revision with `String r -> r | _ -> "")

  (* _default_root_listable: whether a default conversation missing from its root is known gone *)
  let default_root_listable ~known_agent =
    in_thread (fun () -> Restore_launch.default_root_listable ~environ ~kind:known_agent)

  let first_interaction entry =
    in_thread (fun () ->
      match Mesh_first_interaction.directory () with
      | None -> "unknown"
      | Some directory ->
          match Mesh_first_interaction.read ~directory entry with
          | Empty -> "empty" | Unknown -> "unknown" | Interacted -> "interacted")

  let verified_restore_context ?(empty = false) entry =
    if empty && first_interaction entry <> "empty" then
      Error (conflict "Empty resume refused; first interaction evidence is unavailable")
    else Restore_launch.verified_restore_context ~empty ~native:(native_profile_mode ()) ~environ ~home:(home ()) ~profile entry

  (* `if context`: a dict's truthiness *)
  let context_present = function
    | `Null | `Bool false | `Assoc [] | `List [] | `String "" | `Int 0 -> false
    | `Float f when f = 0. -> false
    | `Bool true | `Assoc _ | `List _ | `String _ | `Int _ | `Intlit _ | `Float _ -> true

  let resume_argv agent context =
    Launch_owner.resume_argv deps agent context

  (* The guarded restore already supplies its durable intent nonce. The page
     restore must carry a nonce too: a name returned by launch alone cannot
     establish that an incarnation belongs to the restored conversation. This
     table is local to one request, including a batch of page restores. *)
  let launched_nonces = Hashtbl.create 8

  let new_session ?before_send (start : G7b_launch.start) =
    let nonce = match start.nonce with Some nonce -> nonce | None -> new_nonce () in
    let start = { start with nonce = Some nonce } in
    let* name = match before_send with
      | None -> Launch_owner.new_session t.launch start
      | Some before_send -> Launch_owner.new_session_before_send t.launch ~before_send start in
    Hashtbl.replace launched_nonces name nonce;
    Ok name

  let verified_target entry (target : Mesh_mail_ids.Identity.t) =
    let get item key = match item with `Assoc fields -> List.assoc_opt key fields | _ -> None in
    let field item key = Option.value ~default:`Null (get item key) in
    let name = Mesh_mail_ids.Name.to_string target.name in
    let nonce =
      match Hashtbl.find_opt launched_nonces name with
      | Some nonce -> Some nonce
      | None -> (
          (* Completion of a guarded restore after a process restart. *)
          match field (field entry "restoring") "nonce" with
          | `String nonce -> Some nonce
          | _ -> None)
    in
    match nonce with
    | None -> Ok false
    | Some nonce ->
        let* listed = list () in
        match List.filter (fun item -> field item "name" = `String name) listed with
        | [ item ] ->
            let meta = field item "meta" in
            Ok
              (field meta "nonce" = `String nonce
              && field meta "known_agent" = `String target.agent
              && Option.fold ~none:false ~some:(Mesh_mail_ids.Stamp.equal target.created)
                   (Mesh_mail_ids.Stamp.of_json (field item "created")))
        | _ -> Ok false

  (* agentmail.transfer_incarnation: every MailError (an identity it refuses included) is the caught one *)
  let transfer_mail entry old_ new_ =
    match (Mesh_mail_ids.Identity.of_json old_, Mesh_mail_ids.Identity.of_json new_) with
    | Some old_, Some new_ -> (
        match verified_target entry new_ with
        | Error error when error = Cancelled -> Error error
        | Error _ | Ok false -> Ok G7b_restore.Both_transfer_errors
        | Ok true -> (
            let watches = t.transfer_forge_watches ~old_ ~new_ in
            let mail = in_thread (fun () -> Mesh_agent_mail.Maintenance.transfer_incarnation t.mail ~old_ ~new_) in
            match watches, mail with
            | Ok (), Ok moved -> Ok (G7b_restore.Moved moved)
            | Ok (), Error _ -> Ok G7b_restore.Mail_error
            | Error _, Ok _ -> Ok G7b_restore.Forge_watch_error
            | Error _, Error _ -> Ok G7b_restore.Both_transfer_errors))
    | None, _ | _, None -> Ok G7b_restore.Mail_error

  let mail_retention_ended entry =
    match Respawn_snapshot.valid_entry entry with
    | Some e -> Respawn_snapshot.mail_retention_ended e ~now:(wall ())
    | None -> false

  (* board.transfer: any failure propagates *)
  let board_transfer name created new_ new_created =
    match
      in_thread (fun () ->
          Lifecycle_ends.board_request conf ~op:"transfer"
            [
              ("old_name", `String name);
              ("old_created", Lifecycle_ends.board_number created);
              ("new_name", `String new_);
              ("new_created", Lifecycle_ends.board_number new_created);
            ])
    with
    | Ok _ -> Ok ()
    | Error e -> Error (board_failure e)

  (* _board_store_ready: board.revisions of the offered identity; only a BoardStorageError is "not ready" *)
  let board_store_ready name created =
    let sessions =
      match Lifecycle_ends.board_number created with
      | `Null -> []
      | c -> [ `Assoc [ ("name", `String name); ("created", c) ] ]
    in
    match
      in_thread (fun () ->
          Lifecycle_ends.board_request conf ~op:"revisions" [ ("name", `String name); ("sessions", `List sessions) ])
    with
    | Ok _ -> Ok true
    | Error (Lifecycle_ends.Storage _) -> Ok false
    | Error ((Lifecycle_ends.Not_live | Lifecycle_ends.Conflict | Lifecycle_ends.Value _) as e) ->
        Error (board_failure e)

  let artifact_root = Stores.conf_dir_path conf
  let organization_untouched name created =
    in_thread (fun () -> Stores.Organize_store.with_lock conf (fun () ->
      match Organize_core.load (Stores.Organize_store.read conf) with
      | Organize_core.Fresh data | Organize_core.Valid data -> (
          match List.assoc_opt name data.sessions with
          | None -> true
          | Some (`Assoc fields) -> (
              match List.assoc_opt "created" fields with
              | Some old when Lifecycle_py.is_number old && Lifecycle_py.is_number created ->
                  Lifecycle_py.compare_num old created < 0
              | Some _ | None -> false)
          | Some _ -> false)
      | Organize_core.Corrupt -> false))
  let pending_watches entry =
    match entry_of entry with
    | Error _ -> true
    | Ok entry -> (match entry.agent with
        | None -> false
        | Some agent ->
            match Mesh_mail_ids.Identity.of_json (`Assoc [
                ("id", `String (entry.name :> string)); ("created", entry.created);
                ("agent", `String (Respawn_snapshot.agent_kind_name agent.kind)) ]) with
            | None -> true | Some id -> t.has_forge_watches id)
  let artifact_required = Mesh_artifact_lifecycle.required artifact_root
  let artifact_remove = Mesh_artifact_lifecycle.remove artifact_root
  let artifact_transfer = Mesh_artifact_lifecycle.transfer artifact_root

  let board_remove name created = Lifecycle_ends.forget_board conf name created
  let purge_board = Lifecycle_ends.purge_board t.listing

  (* organize.view(live, False)["folders"]: run under the organisation lock, which it does not take *)
  let organize_view_folders live =
    let* live = Front_lifecycle.live_of live in
    match in_thread (fun () -> Stores.Organize.view conf ~prune:false live) with
    | Ok view -> Ok (`List (List.map (fun f -> `String f) view.Organize_core.view_folders))
    | Error e -> Error (Os_error e)
    | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

  (* organize.apply(op, live): its ValueError is the caught failure ("organisation not restored") *)
  let organize_apply op live =
    match Front_lifecycle.organize_apply t.lifecycle op live with
    | Ok _ -> Ok ()
    | Error e -> if value_error e then Error (Crash ("ValueError: " ^ G7b_error.message e)) else Error e

  let with_lock = Lifecycle_ends.with_lock
end

let restore t ~body =
  let module R = G7b_restore.Make (Env (struct
    let t = t
  end)) in
  R.restore t.state ~body

let discard t ~body =
  let module R = G7b_restore.Make (Env (struct
    let t = t
  end)) in
  R.discard ~body

(* respawn.usable: the entry's directory exists now *)
let usable (e : Respawn_snapshot.entry) = try Sys.is_directory e.cwd with Sys_error _ -> false

(* The (kind, sid) whose _conversation_layout is (data, pattern): G7b_rebind passes the layout it built from the
   checked expected offer (a Claude or Codex conversation id); Restore_launch looks for it by kind and id. *)
let layout_conversation ~data ~pattern =
  let strip ~prefix ~suffix s =
    let p = String.length prefix and n = String.length s - String.length prefix - String.length suffix in
    if n > 0 && String.starts_with ~prefix s && String.ends_with ~suffix s then Some (String.sub s p n) else None
  in
  let found =
    match (data, pattern) with
    | "projects", [ "*"; file ] -> Option.map (fun sid -> ("claude", sid)) (strip ~prefix:"" ~suffix:".jsonl" file)
    | "sessions", [ "*"; "*"; "*"; file ] ->
        Option.map (fun sid -> ("codex", sid)) (strip ~prefix:"rollout-*-" ~suffix:".jsonl" file)
    | _ -> None
  in
  match found with
  | Some (kind, sid) when G7b_rebind.conversation_layout kind (`String sid) = (data, pattern) -> Some (kind, sid)
  | Some _ | None -> None

(* POST /api/restore/rebind: G7b_rebind.ENV on the effects of a restore (the snapshot, the producer's identity
   registry, the launch owner's profile helper, the process's restore and organisation locks) *)
module Rebind_env (D : sig
  val t : t
end) : G7b_rebind.ENV with type owner = Front_lifecycle.owner_browser = struct
  module R = Env (D)

  let t = D.t
  let conf = Front_lifecycle.conf_dir t.lifecycle
  let deps = Launch_owner.deps t.launch

  type owner = Front_lifecycle.owner_browser

  let with_restore_lock f = Lifecycle_ends.with_lock `Restore f
  let with_organisation_lock f = Lifecycle_ends.with_lock `Organisation f

  (* not reached by the rebind (the GET is Front_lifecycle.restore_rebind_offers): the same projection *)
  let legacy_rebind_offers () =
    match
      in_thread (fun () ->
          `List
            (Respawn_snapshot.legacy_rebind_offers ~usable (Listing_files.identities t.files) (Stores.Respawn.current conf)))
    with
    | offers -> Ok offers
    | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

  let parse_expected json = Ok (R.parse_expected json)

  (* respawn.lost_entry(expected["name"]): None (null) when no usable offer has the name *)
  let lost_entry = function
    | `String name -> Result.map (Option.value ~default:`Null) (R.lost_entry name)
    | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ ->
        Error (Crash "TypeError: a session name that is not a str")

  let offer_mismatch entry expected =
    Result.map (fun keys -> `List (List.map (fun k -> `String k) keys)) (R.offer_mismatch entry expected)

  (* respawn.restore_identity: (the resolved entry, "contested" | "unknown" | None), the registry first *)
  let restore_identity entry =
    Result.map
      (fun (resolved, reason) -> (resolved, match reason with Some r -> `String r | None -> `Null))
      (R.restore_identity entry)

  let profile_context ~account ~agent ~expected_revision =
    Result.map
      (function Some c -> Launch_owner.launch_context_json c | None -> `Null)
      (Launch_accounts.profile_launch_context deps.accounts ~account:(Some account) ~agent ~expected_revision)

  (* _profile_launch_context(account, agent, revision): the context, or None (null); a preview names no revision *)
  let profile_launch_context ~account ~agent ~revision =
    let agent = match agent with `String a -> Some a | _ -> None in
    match revision with
    | `String r -> profile_context ~account ~agent ~expected_revision:(Some r)
    | `Null -> profile_context ~account ~agent ~expected_revision:None
    | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ ->
        Error (Crash "TypeError: a context revision that is not a str")

  (* _conversation_found_in_root(root, data, pattern): a falsy root finds nothing *)
  let conversation_found_in_root ~root ~data ~pattern =
    match (root, layout_conversation ~data ~pattern) with
    | _, None -> Error (Crash "ValueError: not a conversation layout")
    | `String r, Some (kind, sid) ->
        Ok (in_thread (fun () -> Restore_launch.conversation_found_in_root ~root:(Some r) ~kind ~sid))
    | v, Some _ when not (G7b_py.truthy v) -> Ok false
    | _, Some _ -> Error (Crash "TypeError: a root that is not a str")

  (* respawn.rebind_offer: the registry read first (respawn.identities), then the snapshot under respawn's lock; a
     changed offer is its LookupError, a failed required write its OSError *)
  let rebind_offer { G7b_rebind.Revalidated.expected; entry; account; revision } =
    let revision = match revision with `String r -> Respawn_snapshot.Revision.of_string r | _ -> None in
    match
      ( Respawn_snapshot.parse_expected expected,
        Respawn_snapshot.valid_entry entry,
        Respawn_snapshot.Account.of_string account,
        revision )
    with
    | Ok x, Some original, Some account, Some revision -> (
        match
          in_thread (fun () ->
              let registry = Listing_files.identities t.files in
              Stores.Respawn.rebind_offer conf ~usable registry x ~original account revision)
        with
        | Ok () -> Ok `Rebound
        | Error `Offer_changed -> Ok `Lookup_error
        | Error (`Write_failed e) -> Error (Os_error e)
        | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e))
    | Error _, _, _, _ | _, None, _, _ | _, _, None, _ | _, _, _, None -> Error (Crash "ValueError: not a checked rebind")
end

let rebind t owner ~body =
  let module R = G7b_rebind.Make (Rebind_env (struct
    let t = t
  end)) in
  R.rebind owner ~body
