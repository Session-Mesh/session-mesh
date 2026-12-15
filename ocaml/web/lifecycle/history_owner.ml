(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The History routes and POST /api/history/resume on the front's owners. *)

open G7b_error
module A = Mesh_history_state.Agent
module H = Front_history
module Stores = Lifecycle_stores


let member key = function `Assoc fields -> Option.value (List.assoc_opt key fields) ~default:`Null | _ -> `Null

(* respawn.GUESSED_SOURCES *)
let guessed row = member "identity_source" (member "agent" row) = `String "history_cwd"

(* live_where: [s for s in data["mesh"] + data["external"] if ...], then min(found, key=_guessed_identity) *)
let live_of_listing (listing : Front_state.listing) ~agent ~sid =
  let external_ = match List.assoc_opt "external" listing.top with Some (`List rows) -> rows | Some _ | None -> [] in
  let found =
    List.filter
      (fun row ->
        let a = member "agent" row in
        member "session_id" a = `String sid && member "type" a = `String agent)
      (listing.rows @ external_)
  in
  match List.find_opt (fun row -> not (guessed row)) found with
  | Some row -> Some row
  | None -> ( match found with row :: _ -> Some row | [] -> None)

let host_of row = match member "host" row with `String h -> Some h | _ -> None

(* what live_where returns, as the resume reads it *)
let resume_live row =
  {
    History_resume.location =
      (match (member "kind" row, member "id" row) with
      | `String "mesh", `String id -> History_resume.Mesh_session id
      | _ -> History_resume.External_terminal);
    host = host_of row;
    guessed = guessed row;
  }

let routes (o : Front_main.owners) ~sw ~env ~(config : Front_env.t) ~lifecycle ~launch ~holds =
  let deps = Launch_owner.deps launch in
  let history = History_web.create () in
  History_web.start ~sw ~clock:(Eio.Stdenv.clock env) history;
  Eio.Switch.on_release sw (fun () -> History_web.shutdown history);
  let index = History_web.history history in
  (* history.newest_for for the listing's _apply_history_identity, which runs on a system thread *)
  o.provide_history_newest (fun ~kind ~cwd ~since ~exclude ->
      match A.of_string kind with
      | None -> None
      | Some agent -> ( try H.call_here index (H.Newest_for { agent; cwd; since; exclude }) with H.Shut_down -> None));
  let accounts = History_accounts.of_view o.view_accounts in
  let live_row agent sid = live_of_listing (o.sessions_held ()) ~agent:(A.to_string agent) ~sid:(H.Sid.to_string sid) in
  (* a DELETE: live_where under the organisation lock *)
  let delete_live agent sid =
    App_locks.with_lock App_locks.organisation (fun () ->
        Option.map (fun row -> { History_routes.host = host_of row }) (live_row agent sid))
  in
  (* a resume: live_where under the restore and organisation locks the resume holds *)
  let resume_live agent sid = Option.map resume_live (live_row agent sid) in
  let home () = Mesh_pycompat.expanduser ~environ:deps.getenv "~" in
  let conf = Front_lifecycle.conf_dir lifecycle in
  let module Host = (val Front_lifecycle.host lifecycle) in
  let module L : History_resume.LAUNCH = struct
    let new_session start = Launch_owner.new_session launch start

    (* shlex.join(agentmcp.inject(agent, resumeargs.resume_argv(agent, [], sid))) *)
    let resume_command ~agent ~sid =
      let kind = A.to_string agent in
      let install = deps.lh.Lh_types.install in
      match (Mesh_clients.named kind, Launch_argv.conversation (H.Sid.to_string sid)) with
      | None, _ -> Error (Crash ("ValueError: no resume command for " ^ kind))
      | _, None -> Error (Crash "ValueError: a conversation id with NUL")
      | Some (module Client), Some conv -> (
          match Client.Resume.argv install (Launch_fs.real ~env:deps.getenv) [] conv with
          | Error (Client_intf.Resume_error (Launch_resume.Refused _ as e)) -> Error (conflict (Launch_resume.message e))
          | Error (Client_intf.Resume_error ((Launch_resume.Home_unknown | Launch_resume.Strict_json _) as e)) ->
              Error (Crash ("refused: " ^ Launch_resume.message e))
          | Error (Client_intf.Unsupported_resume _) -> Error (Crash ("ValueError: no resume command for " ^ kind))
          | Error Client_intf.Invalid_resume_command -> Error (Crash "ValueError: invalid resume command")
          | Ok command -> (
              match
                Client.Launch.inject install (Client_command.argv command)
              with
              | Ok argv -> Ok (Launch_shlex.join argv)
              | Error e -> Error (Crash ("refused: " ^ Launch_inject.message e))))

    (* discover.pi_session_path(sid, *roots) *)
    let pi_transcript ~sid ~root =
      Eio_unix.run_in_systhread ~label:"history-resume" (fun () ->
          Restore_launch.pi_session_path ~environ:deps.process_env ~home:(home ()) (H.Sid.to_string sid) root)

    (* _with_last_label, under the organisation lock the resume holds: every failure is a Failure, which the
       resume logs *)
    let restore_label ~name ~agent ~sid =
      let fail what = failwith what in
      let label =
        match
          Eio_unix.run_in_systhread ~label:"history-resume" (fun () ->
              Stores.conversation conf ~op:"last_label"
                [ ("agent", `String (A.to_string agent)); ("sid", `String (H.Sid.to_string sid)) ])
        with
        | Ok (Stores.Result (`String label)) -> label
        | Ok (Stores.Result _) -> ""
        | Ok Stores.Registry_unreadable -> fail "ConversationRegistryUnreadable"
        | Error message -> fail message
      in
      let live =
        match Host.host (G7b_host.op "list" []) with
        | Ok (`List items as live) when List.for_all G4_routes.valid_item items -> live
        | Ok _ -> fail "ValueError('the host''s list is not usable')"
        | Error e -> fail (G7b_error.message e)
      in
      let others =
        List.filter_map
          (fun s -> match member "name" s with `String n when n <> name -> Some n | _ -> None)
          (match live with `List items -> items | _ -> [])
      in
      let live_names = match Front_lifecycle.live_of live with Ok l -> l | Error e -> fail (G7b_error.message e) in
      let meta =
        match Eio_unix.run_in_systhread (fun () -> Stores.Organize.view conf ~prune:false live_names) with
        | Ok view -> view.Organize_core.view_sessions
        | Error message -> fail message
      in
      let shown =
        others
        @ List.filter_map
            (fun other ->
              match List.assoc_opt other meta with
              | Some { Organize_core.label = `String l; _ } -> Some l
              | Some _ | None -> None)
            others
      in
      if label <> "" && label <> name && not (List.mem label shown) then
        match
          Front_lifecycle.organize_apply lifecycle
            (`Assoc [ ("op", `String "rename"); ("id", `String name); ("label", `String label) ])
            live
        with
        | Ok _ -> ()
        | Error e -> fail (G7b_error.message e)
  end in
  let module R = History_resume.Make (L) in
  let lock m = { History_resume.locked = (fun f -> App_locks.with_lock m f) } in
  History_web.routes ~accounts ~mgr:(Eio.Stdenv.process_mgr env) ~live_where:delete_live history
  @ R.build ~live_where:resume_live ~restore_lock:(lock App_locks.restore)
      ~organisation_lock:(lock App_locks.organisation) ~holds ~sw ~env ~config ~install_dir:o.install_dir ~history
      ~accounts
