(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

module Stores = Lifecycle_stores

type t = {
  conf : Stores.conf_dir;
  organisation_lock : Eio.Mutex.t;
  restore_lock : Eio.Mutex.t;
  host : (module G7b_host.HOST);
}

let host_transport ~clock (module P : Pty_client.TRANSPORT) : (module G7b_host.TRANSPORT) =
  let module C = Pty_client.Make (P) in
  (module struct
    let request ?timeout json =
      match C.request_json ~clock ?timeout json with
      | Ok reply -> Ok reply
      | Error Pty_error.Not_sent -> Error G7b_host.Not_sent
      | Error Pty_error.Bad_reply -> Error G7b_host.Bad_reply
      | Error (Pty_error.Closed | Pty_error.Timed_out) -> Error G7b_host.Unreachable
  end)

(* The two locks are App_locks' process-wide mutexes, not the instance's own: mesh-web builds one instance for
   POST /api/organize and GET /api/restore/rebind (Lifecycle_routes.extra_native) and another for the lifecycle
   routes, and both serialise on the same organisation and restore locks, as server.py's app-wide locks do. *)
let create ~clock ~pty ~conf_dir =
  let module T = (val host_transport ~clock pty) in
  {
    conf = conf_dir;
    organisation_lock = App_locks.organisation;
    restore_lock = App_locks.restore;
    host = (module G7b_host.Make (T));
  }

(* app["organisation_lock"], app["restore_lock"]: asyncio locks, released however the block ends *)
let with_lock lock f =
  Eio.Mutex.lock lock;
  Fun.protect ~finally:(fun () -> Eio.Mutex.unlock lock) f

(* asyncio.to_thread: the stores block (flock, fsync) *)
let in_thread f = Eio_unix.run_in_systhread ~label:"lifecycle-store" f

let os_error e = Os_error (Lifecycle_files.repr_error e)

(* fsutil.conversation_optional: a reply of another shape is the helper's RuntimeError *)
let conversation t ~op fields =
  match Stores.conversation t.conf ~op fields with
  | Ok (Stores.Result _ | Stores.Registry_unreadable) -> Ok ()
  | Error text -> Error (Crash ("RuntimeError: " ^ text))

(* {s["name"]: s["created"] for s in sessions}: KeyError or TypeError on a row of another shape *)
let live_of (listed : json) : Organize_core.live G7b_error.r =
  guard @@ fun () ->
  Ok
    (List.map
       (fun s ->
         match G7b_py.item s "name" with
         | `String name -> (name, G7b_py.item s "created")
         | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ ->
             raise (G7b_py.Crash "TypeError: a session name that is not a str"))
       (G7b_py.list_items listed))

(* organize.apply(body, live) and its conversation-name record of a rename, in one thread as Python's *)
let organize_apply t body listed =
  match Organize_core.parse body with
  | Error e -> Error (bad_request (Organize_core.error_message e))
  | Ok _ -> (
      let* live = live_of listed in
      let record = function
        | None -> Ok ()
        | Some (ev : Organize_core.rename_event) ->
            conversation t ~op:"rename"
              [ ("name", `String ev.r_name); ("created", ev.r_created); ("old", ev.r_old); ("new", `String ev.r_new) ]
      in
      match
        in_thread (fun () ->
            match Stores.Organize.apply t.conf body live with
            | Error (`Refused e) -> Error (bad_request (Organize_core.error_message e))
            | Error (`Write_failed e) -> Error (Os_error e)
            | Error (`View_failed (event, e)) ->
                let* () = record event in
                Error (Os_error e)
            | Ok (view, event) ->
                let* () = record event in
                Ok (Organize_core.view_to_json view))
      with
      | result -> result
      | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e))

let organize_clean = function
  | `String s -> `String (Lifecycle_text.clean s)
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ -> `String ""

let rename_folder t old_ new_ =
  match (old_, new_) with
  | `String old_name, `String new_name -> (
      match in_thread (fun () -> Stores.Respawn.rename_folder t.conf ~old_name ~new_name) with
      | Ok () -> Ok ()
      | Error e -> Error (Os_error e)
      | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e))
  | _ -> Error (Crash "TypeError: a folder name that is not a str")

let not_wired what = Error (Crash ("not wired natively: " ^ what))

let organize t ~body =
  let module H = (val t.host) in
  let module K = struct
    (* POST /api/kill/{name} is not bound: [_describe_with_hooks] (discover.describe) has no native
       implementation, and the conversation names it observes before the kill would be lost. *)
    let observe_names _ = not_wired "_describe_with_hooks"
    let close_conversation _ _ = not_wired "conversation close"
    let forget_killed _ _ = not_wired "board and open-queue cleanup"
    let organize_apply body live = organize_apply t body live
    let organize_clean = organize_clean
    let rename_folder old_ new_ = rename_folder t old_ new_
    let with_organisation_lock f = with_lock t.organisation_lock f
  end in
  let module R = G7b_session.Make_routes (H) (K) in
  R.organize ~body

(* respawn.usable: the entry's directory exists now *)
let usable (e : Respawn_snapshot.entry) = try Sys.is_directory e.cwd with Sys_error _ -> false

type owner_browser = Mesh_server_auth.Auth.browser_owner Mesh_server_auth.Auth.request

let restore_rebind_offers t (owner : owner_browser) =
  let module E = struct
    type owner = owner_browser

    let with_restore_lock f = with_lock t.restore_lock f
    let with_organisation_lock f = with_lock t.organisation_lock f

    (* respawn.legacy_rebind_offers, under respawn's lock, in a thread *)
    let legacy_rebind_offers () =
      match
        in_thread (fun () ->
            (* the identity registry (respawn.identities): a Claude offer names its conversation only there *)
            let registry =
              match
                Mesh_identity.read ~formats:Respawn_snapshot.formats
                  (Filename.concat (Stores.conf_dir_path t.conf) "session-identities.json")
              with
              | Mesh_identity.Missing -> Mesh_identity.empty
              | Mesh_identity.Read (registry, _) -> registry
            in
            `List (Respawn_snapshot.legacy_rebind_offers ~usable registry (Stores.Respawn.current t.conf)))
      with
      | offers -> Ok offers
      | exception ((Unix.Unix_error _ | Sys_error _) as e) -> Error (os_error e)

    (* Only the GET is answered here. POST /api/restore/rebind needs the launch owner's profile helper and
       the producer's identity registry: it is Restore_owner.rebind (ocaml/web/lifecycle). *)
    let parse_expected _ = not_wired "respawn.parse_expected"
    let lost_entry _ = not_wired "respawn.lost_entry"
    let offer_mismatch _ _ = not_wired "respawn.offer_mismatch"
    let restore_identity _ = not_wired "respawn.restore_identity"
    let profile_launch_context ~account:_ ~agent:_ ~revision:_ = not_wired "_profile_launch_context"
    let conversation_found_in_root ~root:_ ~data:_ ~pattern:_ = not_wired "_conversation_found_in_root"
    let rebind_offer _ = not_wired "respawn.rebind_offer"
  end in
  let module R = G7b_rebind.Make (E) in
  R.offers owner

let host t = t.host
let conf_dir t = t.conf
