(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Mesh_watch_store

let ok = function Ok x -> x | Error _ -> Alcotest.fail "expected store result"

let with_path f =
  let dir = Filename.temp_file "mesh-watch-store" "" in
  Unix.unlink dir;
  Unix.mkdir dir 0o700;
  let path = Filename.concat dir "watch.sqlite3" in
  Fun.protect
    ~finally:(fun () ->
      Unix.unlink path;
      Unix.rmdir dir)
    (fun () -> f path)

let recipient stamp =
  let open Mesh_mail_ids in
  Identity.make
    ~name:(Option.get (Name.of_string "session"))
    ~created:(Option.get (Stamp.of_float stamp))
    ~agent:"codex"
  |> Option.get

let occurrence key = { key; text = "New PR event " ^ key }

let lifecycle () =
  with_path (fun path ->
      let store = ok (open_store path) in
      let bind store recipient baseline =
        ok (register store ~recipient ~binding:"repo/pr:17" ~baseline)
      in
      let watch = bind store (recipient 1.) [ occurrence "initial" ] in
      ok (observe store watch [ occurrence "initial"; occurrence "new" ]);
      let d =
        match ok (pending store watch) with
        | [ d ] -> d
        | _ -> Alcotest.fail "expected new event"
      in
      Alcotest.(check bool) "claim" true (ok (claim store watch d));
      Alcotest.(check bool) "claim once" false (ok (claim store watch d));
      close store;
      let store = ok (open_store path) in
      Fun.protect
        ~finally:(fun () -> close store)
        (fun () ->
          let check_empty name w =
            Alcotest.(check int) name 0 (List.length (ok (pending store w)))
          in
          let same = bind store (recipient 1.) [ occurrence "different" ] in
          check_empty "unknown outcome is not replayed" same;
          Alcotest.(check (list string))
            "recover claim identity" [ d.id ]
            (List.map (fun d -> d.id) (ok (claimed store same)));
          (match ok (subscriptions store) with
          | [ { recipient = saved; binding = "repo/pr:17"; _ } ]
            when Mesh_mail_ids.Identity.equal saved (recipient 1.) ->
              ()
          | _ -> Alcotest.fail "cannot recover subscription identity");
          Alcotest.(check bool)
            "resolve committed effect" true
            (ok (resolve store same d `Accepted));
          ok (observe store same [ occurrence "new" ]);
          check_empty "once after restart" same;
          let other = bind store (recipient 2.) [] in
          check_empty "new incarnation" other;
          Alcotest.(check bool)
            "cannot claim another watch's delivery" false
            (ok (claim store other d));
          ok (revoke store same);
          match observe store same [ occurrence "later" ] with
          | Error Revoked -> ()
          | _ -> Alcotest.fail "revoked watch accepted events"))

let display_metadata () =
  with_path (fun path ->
      let owner = recipient 1. and binding = "https://git.example/group/repo/pull/7" in
      let store = ok (open_store path) in
      let watch = ok (register store ~recipient:owner ~binding ~baseline:[]) in
      close store;
      (* Original v1 databases predate the optional metadata table. *)
      let db = Sqlite3.db_open path in
      assert (Sqlite3.exec db "DROP TABLE watch_titles" = Sqlite3.Rc.OK);
      assert (Sqlite3.db_close db);
      let store = ok (open_store path) in
      let rows store owner = ok (active_displays store ~recipient:owner) in
      Alcotest.(check bool) "old active binding still visible" true
        (rows store owner = [ (binding, None) ]);
      let display_title = { grant = "scope"; title = "Release <candidate>" } in
      ok (observe ~display_title store watch [ occurrence "new" ]);
      let update = { display_title with title = "Partial title" } in
      Alcotest.(check bool) "invalid events roll back metadata and deliveries" true
        (observe ~display_title:update store watch [ occurrence "" ] = Error Invalid);
      let invalid_title = { display_title with title = "" } in
      Alcotest.(check bool) "invalid metadata rejects an entire observation" true
        (observe ~display_title:invalid_title store watch [occurrence "rolled-back"] = Error Invalid);
      Alcotest.(check (list string)) "previous event insertion is rolled back" ["new"]
        (List.map (fun d -> d.event.key) (ok (pending store watch)));
      close store;
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () ->
        Alcotest.(check bool) "restart retained complete observation" true
          (rows store owner = [ (binding, Some display_title) ]);
        Alcotest.(check bool) "same name, different incarnation" true
          (rows store (recipient 2.) = []);
        ok (observe store watch []);
        Alcotest.(check bool) "completed read without a usable title keeps the link alone"
          true (rows store owner = [ (binding, None) ]);
        let prepared = rows store owner in
        let other_handle = ok (open_store path) in
        Fun.protect ~finally:(fun () -> close other_handle)
          (fun () -> ok (revoke other_handle watch));
        Alcotest.(check bool) "cannot publish after a concurrent revocation" false
          (displays_current store ~recipient:owner prepared);
        Alcotest.(check bool) "revoked watch is immediately absent" true
          (rows store owner = [])))

let dispatcher () =
  let module Dispatch = Mesh_watch_dispatch in
  with_path (fun path ->
      let store = ok (open_store path) in
      Fun.protect
        ~finally:(fun () -> close store)
        (fun () ->
          let allow = ref true
          and sent = ref []
          and receipt = ref Dispatch.Unknown in
          let read = ref (Ok [ occurrence "initial" ]) in
          let hooks : Dispatch.hooks =
            {
              blocking = (fun f -> f ());
              authorize = (fun ~recipient:_ ~binding:_ -> !allow);
              read = (fun ~recipient:_ ~binding:_ -> Result.map
                (fun events -> { Dispatch.events; display_title = None }) !read);
              deliver =
                (fun _ d ->
                  sent := d.id :: !sent;
                  Dispatch.Unknown);
              receipt = (fun _ _ -> !receipt);
            }
          in
          let watch =
            ok
              (Dispatch.register hooks store ~recipient:(recipient 1.)
                 ~binding:"repo/pr:17")
          in
          let retry_read ~recipient:_ ~binding:_ =
            Alcotest.fail "idempotent registration must not contact the forge"
          in
          let retry =
            ok
              (Dispatch.register
                 { hooks with read = retry_read }
                 store ~recipient:(recipient 1.) ~binding:"repo/pr:17")
          in
          Alcotest.(check string)
            "retry returns the same watch ID" (id watch) (id retry);
          let sub =
            match ok (subscriptions store) with
            | [ sub ] -> sub
            | _ -> Alcotest.fail "expected watch"
          in
          ok (Dispatch.poll hooks store sub);
          Alcotest.(check int) "baseline quiet" 0 (List.length !sent);
          read :=
            Ok
              [
                occurrence "initial";
                occurrence "new-comment";
                occurrence "new-state";
              ];
          ok (Dispatch.poll hooks store sub);
          ok (Dispatch.poll hooks store sub);
          Alcotest.(check int)
            "two messages, no retry while uncertain" 2 (List.length !sent);
          receipt := Dispatch.Accepted;
          ok (Dispatch.poll hooks store sub);
          Alcotest.(check int)
            "reconciled" 0
            (List.length (ok (claimed store watch)));
          let read_revoked ~recipient:_ ~binding:_ =
            allow := false;
            Ok { Dispatch.events = [ occurrence "new-after-revoke" ]; display_title = None }
          in
          match Dispatch.poll { hooks with read = read_revoked } store sub with
          | Error Denied ->
              Alcotest.(check int)
                "revocation in flight" 0
                (List.length (ok (pending store watch)))
          | _ -> Alcotest.fail "accepted poll after revocation"))

let notice () =
  with_path (fun path ->
      let owner = recipient 1. and reused = recipient 2. in
      let store = ok (open_store path) in
      let watch =
        ok (register store ~recipient:owner ~binding:"repo/pr:17" ~baseline:[])
      in
      ok (observe store watch [ occurrence "new" ]);
      let d =
        match ok (pending store watch) with
        | [ d ] -> d
        | _ -> Alcotest.fail "missing pending event"
      in
      Alcotest.(check bool) "claim" true (ok (claim store watch d));
      Alcotest.(check bool)
        "commit notice" true
        (ok (accept_notice store watch d));
      close store;
      let store = ok (open_store path) in
      Fun.protect
        ~finally:(fun () -> close store)
        (fun () ->
          let list r =
            List.map (fun d -> d.id) (ok (notices store ~recipient:r))
          in
          Alcotest.(check bool)
            "replay accepted notice" true
            (ok (accept_notice store watch d));
          Alcotest.(check (list string))
            "unapproved notice stays private" [] (list owner);
          Alcotest.(check bool)
            "no wake before consent" true
            (ok (claim_notice_wake store watch ~now:100.) = None);
          ok (decide_notices store watch ~allow:true);
          Alcotest.(check (list string))
            "exactly one notice" [ d.id ] (list owner);
          Alcotest.(check bool)
            "approved notice can only be reserved once" true
            (match ok (claim_notice_wake store watch ~now:100.) with
            | Some (batch, [ id ], _token) ->
                batch = d.id && id = d.id
                && ok (claim_notice_wake store watch ~now:100.) = None
            | _ -> false);
          Alcotest.(check (list string))
            "new incarnation cannot read notice" [] (list reused);
          Alcotest.(check bool)
            "new incarnation cannot acknowledge notice" false
            (ok (acknowledge_notice store ~recipient:reused ~id:d.id));
          Alcotest.(check bool)
            "recipient acknowledgement" true
            (ok (acknowledge_notice store ~recipient:owner ~id:d.id));
          Alcotest.(check bool)
            "receipt survives acknowledgement" true
            (ok (accept_notice store watch d));
          Alcotest.(check (list string))
            "acknowledged message remains hidden" [] (list owner)))

let recover_wake_lease () =
  with_path (fun path ->
      let owner = recipient 1. in
      let store = ok (open_store path) in
      let watch =
        ok (register store ~recipient:owner ~binding:"repo/pr:17" ~baseline:[])
      in
      ok (decide_notices store watch ~allow:true);
      ok (observe store watch [ occurrence "new" ]);
      let delivery = List.hd (ok (pending store watch)) in
      ignore (ok (claim store watch delivery));
      ignore (ok (accept_notice store watch delivery));
      let initial =
        match ok (claim_notice_wake store watch ~now:100.) with
        | Some (batch, [ id ], token) when batch = delivery.id && id = delivery.id ->
            token
        | _ -> Alcotest.fail "expected initial wake claim"
      in
      close store;
      let store = ok (open_store path) in
      Fun.protect
        ~finally:(fun () -> close store)
        (fun () ->
          let expires = 100. +. wake_claim_lease_seconds in
          Alcotest.(check bool)
            "ambiguous claim remains held before its lease expires" true
            (ok (claim_notice_wake store watch ~now:(expires -. 0.001)) = None);
          let batch, ids, replacement =
            match ok (claim_notice_wake store watch ~now:expires) with
            | Some claim -> claim
            | None -> Alcotest.fail "expired wake claim was not recovered"
          in
          Alcotest.(check string) "same stable batch" delivery.id batch;
          Alcotest.(check (list string)) "same notice ids" [ delivery.id ] ids;
          Alcotest.(check bool) "new fencing token" true (replacement <> initial);
          ok (defer_notice_wake store watch ~token:initial ids);
          Alcotest.(check bool)
            "late refusal cannot clear the replacement lease" true
            (ok (claim_notice_wake store watch ~now:expires) = None);
          ok (defer_notice_wake store watch ~token:replacement ids);
          Alcotest.(check bool)
            "current definite refusal releases the claim" true
            (match ok (claim_notice_wake store watch ~now:expires) with
            | Some (same, same_ids, _) -> same = batch && same_ids = ids
            | None -> false)))

let migrate_v1_wake_claim () =
  with_path (fun path ->
      let fd =
        Unix.openfile path [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL ] 0o600
      in
      Unix.close fd;
      let owner = recipient 1. in
      let recipient_key =
        Digestif.SHA256
          .(Yojson.Safe.to_string
              (`List
                [
                  `String (Mesh_mail_ids.Name.to_string owner.name);
                  `Float (Mesh_mail_ids.Stamp.to_float owner.created);
                  `String owner.agent;
                ])
           |> digest_string |> to_hex)
      in
      let watch_id =
        Digestif.SHA256
          .(Yojson.Safe.to_string
              (`List [ `String recipient_key; `String "repo/pr:17" ])
           |> digest_string |> to_hex)
      in
      let notice = String.make 64 'a' in
      let db = Sqlite3.db_open path in
      let setup =
        "CREATE TABLE watches (id TEXT PRIMARY KEY, active INTEGER NOT NULL, \
         recipient TEXT NOT NULL, recipient_key TEXT NOT NULL, binding TEXT NOT \
         NULL, notice_consent INTEGER NOT NULL DEFAULT 0); \
         CREATE TABLE events (watch TEXT NOT NULL REFERENCES watches(id), key \
         TEXT NOT NULL, message TEXT NOT NULL, state INTEGER NOT NULL, PRIMARY \
         KEY (watch,key)); CREATE TABLE notices (id TEXT PRIMARY KEY, watch \
         TEXT NOT NULL, key TEXT NOT NULL, acknowledged INTEGER NOT NULL \
         DEFAULT 0, wake_claimed INTEGER NOT NULL DEFAULT 0, FOREIGN KEY \
         (watch,key) REFERENCES events(watch,key)); \
         INSERT INTO watches VALUES ('"
        ^ watch_id ^ "',1,'"
        ^ Yojson.Safe.to_string (Mesh_mail_ids.Identity.to_json owner)
        ^ "','"
        ^ recipient_key
        ^ "','repo/pr:17',1); INSERT INTO events VALUES ('"
        ^ watch_id ^ "','legacy-event','notice',2); INSERT INTO notices VALUES ('"
        ^ notice ^ "','"
        ^ watch_id
        ^ "','legacy-event',0,1); \
         PRAGMA user_version=1"
      in
      let rc = Sqlite3.exec db setup in
      Alcotest.(check bool) "legacy fixture created" true (Sqlite3.Rc.is_success rc);
      Alcotest.(check bool) "legacy db closed" true (Sqlite3.db_close db);
      let store = ok (open_store path) in
      let watch =
        match ok (find store ~recipient:owner ~binding:"repo/pr:17") with
        | Some watch -> watch
        | None -> Alcotest.fail "migrated watch was not found"
      in
      Fun.protect
        ~finally:(fun () -> close store)
        (fun () ->
          Alcotest.(check bool)
            "pre-lease claimed notice recovers after migration" true
            (match ok (claim_notice_wake store watch ~now:100.) with
            | Some (id, [ same ], _) -> id = notice && same = notice
            | _ -> false)))

let recover_claim () =
  with_path (fun path ->
      let owner = recipient 1. in
      let store = ok (open_store path) in
      let watch =
        ok (register store ~recipient:owner ~binding:"repo/pr:17" ~baseline:[])
      in
      ok (decide_notices store watch ~allow:true);
      ok (observe store watch [ occurrence "new" ]);
      let delivery = List.hd (ok (pending store watch)) in
      ignore (ok (claim store watch delivery));
      close store;
      let store = ok (open_store path) in
      Fun.protect
        ~finally:(fun () -> close store)
        (fun () ->
          let recovered = List.hd (ok (claimed store watch)) in
          let accepted = ok (accept_notice store watch recovered) in
          Alcotest.(check bool) "claim can complete after restart" true accepted;
          Alcotest.(check (list string))
            "one recovered notice" [ delivery.id ]
            (List.map (fun d -> d.id) (ok (notices store ~recipient:owner)))))

let () =
  Alcotest.run "Forge watch store"
    [
      ( "durable events",
        [
          Alcotest.test_case "baseline, crash, dedup and revocation" `Quick
            lifecycle;
          Alcotest.test_case "legacy and atomic display metadata" `Quick display_metadata;
          Alcotest.test_case "poll and reconcile through callbacks" `Quick
            dispatcher;
          Alcotest.test_case "atomic notice receipt and incarnation" `Quick
            notice;
          Alcotest.test_case "recover crash between claim and acceptance" `Quick
            recover_claim;
          Alcotest.test_case "wake reservation lease recovers after crash" `Quick
            recover_wake_lease;
          Alcotest.test_case "migrate a legacy permanent wake claim" `Quick
            migrate_v1_wake_claim;
        ] );
    ]
