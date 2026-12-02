(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The two writers of sessions-snapshot.json in the front: the restore owner's rebind
   (Lifecycle_stores.Respawn.rebind_offer, POST /api/restore/rebind) and the listing producer's
   record (Listing_files.record, each listing round). They share one process lock
   (Process_locks.respawn): a round that starts after the rebind has read the snapshot waits until
   the rebind has written it, so neither write undoes the other. The rebind's read is hooked: it
   starts the round in another thread, then waits long enough for an unlocked round to write. *)

let scratch () =
  let dir = Filename.temp_file "snapshot-writers-" "" in
  Sys.remove dir;
  Unix.mkdir dir 0o700;
  dir

let sid = "a1111111-2222-4333-8444-555555555555"
let revision = String.make 64 '1'

(* The rebind's store: Lifecycle_stores', its lock included, with a hook run once after a read. *)
let hook : (unit -> unit) option ref = ref None

module Hooked_store = struct
  include Lifecycle_stores.Respawn_store

  let read t =
    let text = read t in
    (match !hook with
    | Some f ->
        hook := None;
        f ()
    | None -> ());
    text
end

module Hooked = Respawn_snapshot.Make (Hooked_store)

let seeded work =
  Printf.sprintf
    {|{"version": 1, "host": null, "live": [], "lost": [{"name": "leg", "cwd": %S, "created": 1700000000,
      "agent": {"type": "claude", "session_id": %S, "argv": ["claude"]}, "cmd": null, "lost_at": %.3f,
      "org": {"label": null, "folder": null, "rank": null}, "account": "old"}]}|}
    work sid
    (Unix.gettimeofday () -. 60.)

let rebind_and_round_serialised () =
  let conf = scratch () in
  let work = Filename.concat conf "work" in
  Unix.mkdir work 0o700;
  Out_channel.with_open_bin (Filename.concat conf "sessions-snapshot.json") (fun oc -> output_string oc (seeded work));
  let store = Lifecycle_stores.conf_dir conf in
  let original =
    match (Lifecycle_stores.Respawn.current store).Respawn_snapshot.lost with
    | [ e ] -> e
    | _ -> Alcotest.fail "one seeded offer"
  in
  let expected =
    match
      Respawn_snapshot.parse_expected
        (`Assoc
          [
            ("name", `String "leg"); ("created", `Int 1700000000); ("agent_kind", `String "claude");
            ("resume_id", `String sid); ("cwd", `String work);
          ])
    with
    | Ok x -> x
    | Error _ -> Alcotest.fail "expected"
  in
  let account = Option.get (Respawn_snapshot.Account.of_string "work") in
  let revision = Option.get (Respawn_snapshot.Revision.of_string revision) in
  let files =
    Listing_files.create ~conf_dir:conf ~wall:Unix.gettimeofday ~mono:Unix.gettimeofday ~log:(fun _ -> ())
  in
  (* a listing round that records a new live session *)
  let round () =
    ignore
      (Listing_files.record files
         ~mesh:[ `Assoc [ ("name", `String "live1"); ("cwd", `String work); ("created", `Float 1800000000.5) ] ]
         ~host:(Some "1:1") ~seen:[] ~nonces:[] ~order:(Unix.gettimeofday ()))
  in
  let thread = ref None in
  hook :=
    Some
      (fun () ->
        thread := Some (Thread.create round ());
        (* an unlocked round writes well within this *)
        Thread.delay 0.5);
  let usable (e : Respawn_snapshot.entry) = Sys.file_exists e.cwd in
  (match Hooked.rebind_offer store ~usable Mesh_identity.empty expected ~original account revision with
  | Ok () -> ()
  | Error `Offer_changed -> Alcotest.fail "offer changed"
  | Error (`Write_failed e) -> Alcotest.fail e);
  Option.iter Thread.join !thread;
  let state = Lifecycle_stores.Respawn.current store in
  Alcotest.(check (list string))
    "the round's live session kept" [ "live1" ]
    (List.map (fun (e : Respawn_snapshot.entry) -> (e.name :> string)) state.Respawn_snapshot.live);
  match state.Respawn_snapshot.lost with
  | [ e ] ->
      Alcotest.(check (option string))
        "the rebind kept" (Some "work")
        (Option.map (fun (a : Respawn_snapshot.Account.t) -> (a :> string)) e.account)
  | _ -> Alcotest.fail "one offer"

let () =
  Alcotest.run "snapshot_writers"
    [ ("respawn lock", [ Alcotest.test_case "rebind and listing round" `Quick rebind_and_round_serialised ]) ]
