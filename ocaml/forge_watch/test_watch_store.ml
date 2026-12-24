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

(* The owner's decision a watch needs: granted (automatically here). *)
let grant_pair store recipient binding =
  match ok (request store ~recipient ~binding ~auto:true ~now:1.) with
  | Allowed grant -> grant
  | Awaiting_owner _ | Refused -> Alcotest.fail "expected a granted pair"

let watch_of store ~recipient ~binding ~baseline =
  ignore (grant_pair store recipient binding);
  register store ~recipient ~binding ~baseline

let standalone_observations () =
  with_path (fun path ->
    let store = ok (open_store path) in
    Fun.protect ~finally:(fun () -> close store) (fun () ->
      let owner = recipient 1. in
      let issue = "https://github.com/team/repo/issues/7" in
      let pipeline = "https://gitlab.com/team/repo/-/pipelines/7" in
      let issue_watch = ok (watch_of store ~recipient:owner ~binding:issue ~baseline:[ occurrence "old" ]) in
      ignore (grant_pair store owner pipeline);
      let sample value = [ Mesh_forge_signals.Standalone_ci,
        [ { Mesh_forge_signals.id = "7"; value; message = Some ("Pipeline " ^ value) } ] ] in
      let ci_watch = ok (register store ~recipient:owner ~binding:pipeline ~baseline:[] ~signals:(sample "pending")) in
      let deliveries watch = List.map (fun (d : delivery) -> d.event.text) (ok (pending store watch)) in
      Alcotest.(check (list string)) "quiet issue baseline" [] (deliveries issue_watch);
      Alcotest.(check (list string)) "quiet pipeline baseline" [] (deliveries ci_watch);
      for _ = 1 to 2 do
        ok (observe store issue_watch [ occurrence "old"; occurrence "new" ]);
        ok (observe store ci_watch ~signals:(sample "running") [])
      done;
      Alcotest.(check (list string)) "new comment once" [ "New PR event new" ] (deliveries issue_watch);
      Alcotest.(check (list string)) "new status once" [ "Pipeline running" ] (deliveries ci_watch);
      ok (observe store ci_watch ~signals:(sample "failed") []);
      ok (observe store ci_watch ~signals:(sample "running") []);
      Alcotest.(check (list string)) "same status after a transition still notifies"
        [ "Pipeline running"; "Pipeline failed"; "Pipeline running" ] (deliveries ci_watch)))

let signal_history () =
  let open Mesh_forge_signals in
  with_path (fun path ->
      let owner = recipient 1. and binding = "https://github.com/team/repo/pull/42" in
      let store = ok (open_store path) in
      let grant = grant_pair store owner binding in
      let watch = ok (register store ~recipient:owner ~binding ~baseline:[ occurrence "old" ]) in
      close store;
      let db = Sqlite3.db_open path in
      Alcotest.(check string) "fixture has a v7 store with an existing watch" "OK"
        (Sqlite3.exec db "DROP TABLE watch_signals; DROP INDEX watches_grant; DROP INDEX grants_default_url; ALTER TABLE grants DROP COLUMN default_url; PRAGMA user_version=7" |> Sqlite3.Rc.to_string);
      ignore (Sqlite3.db_close db);
      let sample id value message = { id; value; message = Some message } in
      let refs sha target =
        [ Head, [ sample "head" sha "Push" ]; Target, [ sample "target" target "Retarget" ] ]
      in
      let pipeline result message =
        [ Gitlab_pipelines, [ { id = "47"; value = result; message } ] ]
      in
      let workflow id result = [ Github_workflows, [ sample id result "Workflow success" ] ] in
      let baseline = refs "A" "main" in
      let scope store watch =
        List.map (fun (d : delivery) -> d.id, d.event.text) (ok (pending store watch))
      in
      let check_messages store watch expected =
        Alcotest.(check (list string)) "pending notice texts" expected
          (List.map snd (scope store watch))
      in
      let store = ok (open_store path) in
      Alcotest.(check (option string)) "legacy omitted account is pinned during migration" (Some binding)
        (ok (default_binding store ~recipient:owner ~url:binding));
      ok (observe ~signals:baseline store watch [ occurrence "old"; occurrence "new" ]);
      check_messages store watch [ "New PR event new" ];
      ok (observe ~signals:(pipeline "success" (Some "Pipeline success")) store watch []);
      check_messages store watch [ "New PR event new" ];
      ok (observe ~signals:(refs "B" "stable") store watch []);
      close store;
      let db = Sqlite3.db_open path in
      Alcotest.(check string) "fixture has a v8 store with saved signals" "OK"
        (Sqlite3.exec db "DROP INDEX watches_grant; DROP INDEX grants_default_url; ALTER TABLE grants DROP COLUMN default_url; PRAGMA user_version=8" |> Sqlite3.Rc.to_string);
      ignore (Sqlite3.db_close db);
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () ->
          let previous = [ "New PR event new"; "Push"; "Retarget" ] in
          check_messages store watch previous;
          Alcotest.(check bool) "failed write rolls back snapshots and generated notices" true
            (observe ~signals:baseline store watch [ occurrence "" ] = Error Invalid);
          check_messages store watch previous;
          ok (observe ~signals:baseline store watch []);
          let previous = previous @ [ "Push"; "Retarget" ] in
          check_messages store watch previous;
          let timed now signals =
            ok (observe ~activity:{ fingerprint = "unchanged"; now; closed = false }
                  ~signals store watch [])
          in
          timed 10. (pipeline "success" (Some "Pipeline success"));
          timed 70. [];
          Alcotest.(check bool) "unavailable signal leaves open-watch backoff in place" false
            (ok (due store watch ~now:130.));
          Alcotest.(check bool) "unavailable signal allows the interval to double" true
            (ok (due store watch ~now:190.));
          check_messages store watch previous;
          timed 190. (pipeline "pending" None);
          Alcotest.(check bool) "a known pending retry resets the open-watch interval" true
            (ok (due store watch ~now:250.));
          check_messages store watch previous;
          timed 250. (pipeline "success" (Some "Pipeline success"));
          ok (observe ~signals:[ Github_workflows, [] ] store watch []);
          ok (observe ~signals:(workflow "51" "1:success") store watch []);
          let previous = previous @ [ "Pipeline success"; "Workflow success" ] in
          check_messages store watch previous;
          ignore (ok (revoke_grant store ~id:grant.grant_id ~now:2.));
          ignore (ok (resume_grant store ~id:grant.grant_id ~now:3.));
          let resumed =
            ok (register ~signals:(refs "Z" "dev" @ workflow "52" "1:success")
                  store ~recipient:owner ~binding ~baseline:[])
          in
          check_messages store resumed previous;
          Alcotest.(check bool) "earlier activation cannot update the new signal baseline" true
            (observe ~signals:baseline store watch [] = Error Revoked);
          ok (observe ~signals:(refs "A" "dev" @ workflow "51" "1:success") store resumed []);
          check_messages store resumed (previous @ [ "Push" ]);
          ok (observe ~signals:(workflow "51" "2:success") store resumed []);
          check_messages store resumed (previous @ [ "Push"; "Workflow success" ]);
          let ids = List.map fst (scope store resumed) in
          Alcotest.(check int) "recurring values and resume have unique delivery IDs"
            (List.length ids) (List.length (List.sort_uniq String.compare ids));
          let restored = recipient 2. in
          ok (transfer_incarnation store ~old_:owner ~new_:restored);
          let restored_watch = match ok (find store ~recipient:restored ~binding) with
            | `Watching watch -> watch
            | `Approved _ -> Alcotest.fail "restored watch is no longer active"
          in
          Alcotest.(check string) "restore keeps signal history under the same watch" (id resumed) (id restored_watch);
          ok (observe ~signals:(refs "A" "dev" @ workflow "51" "2:success") store restored_watch []);
          check_messages store restored_watch (previous @ [ "Push"; "Workflow success" ]);
          ok (observe ~signals:(refs "C" "dev") store restored_watch []);
          check_messages store restored_watch (previous @ [ "Push"; "Workflow success"; "Push" ])))

let lifecycle () =
  with_path (fun path ->
      let store = ok (open_store path) in
      let bind store recipient baseline =
        ok (watch_of store ~recipient ~binding:"repo/pr:17" ~baseline)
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

let polling_schedule () =
  with_path (fun path ->
      let recipient = recipient 1. and binding = "repo/pr:17" in
      let store = ok (open_store path) in
      let grant = grant_pair store recipient binding in
      let start store ~now ~closed =
        let activity = { now; closed; fingerprint = "initial" } in
        ok (register ~activity store ~recipient ~binding ~baseline:[])
      in
      let check store watch deadline =
        Alcotest.(check bool) "before deadline" false
          (ok (due store watch ~now:(deadline -. 0.1)));
        Alcotest.(check bool) "at deadline" true
          (ok (due store watch ~now:deadline))
      in
      let watch = start store ~now:1. ~closed:false in
      check store watch 61.;
      ok (observe ~activity:{ now = 61.; closed = false; fingerprint = "initial" }
            store watch []);
      close store;
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () ->
          check store watch 181.;
          let now = ref 181. in
          let poll closed fingerprint seconds =
            let activity = { now = !now; closed; fingerprint } in
            ok (observe ~activity store watch []);
            now := !now +. seconds;
            check store watch !now
          in
          List.iter (poll false "initial") [ 240.; 480.; 960.; 1920.; 3600.; 3600. ];
          poll false "edited" 60.;
          poll true "closed" 3600.;
          poll true "closed with new comment" 3600.;
          poll false "reopened" 60.;
          poll false "initial" 60.;
          poll false "initial" 120.;
          let resume closed =
            ignore (ok (revoke_grant store ~id:grant.grant_id ~now:!now));
            ignore (ok (resume_grant store ~id:grant.grant_id ~now:!now));
            start store ~now:!now ~closed
          in
          check store (resume false) (!now +. 60.);
          Alcotest.(check bool) "old activation is stale" true
            (due store watch ~now:!now = Error Revoked);
          check store (resume true) (!now +. 3600.)))

let display_metadata () =
  with_path (fun path ->
      let owner = recipient 1. and binding = "https://git.example/group/repo/pull/7" in
      let store = ok (open_store path) in
      let watch = ok (watch_of store ~recipient:owner ~binding ~baseline:[]) in
      close store;
      (* Original v1 databases predate the optional metadata table. *)
      let db = Sqlite3.db_open path in
      assert (Sqlite3.exec db "DROP TABLE watch_titles" = Sqlite3.Rc.OK);
      assert (Sqlite3.db_close db);
      let store = ok (open_store path) in
      let rows store owner =
        List.map (fun d -> (d.url, d.cached)) (ok (displays store ~recipient:owner))
      in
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
        let prepared = ok (displays store ~recipient:owner) in
        let other_handle = ok (open_store path) in
        Fun.protect ~finally:(fun () -> close other_handle)
          (fun () ->
            let grant = Option.get (ok (granted other_handle ~recipient:owner ~binding)) in
            ignore (ok (revoke_grant other_handle ~id:grant.grant_id ~now:2.)));
        Alcotest.(check bool) "cannot publish after a concurrent revocation" false
          (displays_current store ~recipient:owner prepared);
        Alcotest.(check (list bool)) "a stopped watch is immediately marked stopped" [ true ]
          (List.map (fun d -> d.stopped) (ok (displays store ~recipient:owner)))))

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
                (fun events -> { Dispatch.events; display_title = None; activity = None; signals = [] }) !read);
              deliver =
                (fun _ d ->
                  sent := d.id :: !sent;
                  Dispatch.Unknown);
              receipt = (fun _ _ -> !receipt);
            }
          in
          ignore (grant_pair store (recipient 1.) "repo/pr:17");
          let watch =
            ok
              (Dispatch.register hooks store ~recipient:(recipient 1.)
                 ~binding:"repo/pr:17")
          in
          let retry_read ~recipient:_ ~binding:_ =
            Alcotest.fail "unexpected forge read between polls"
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
          let closed_read ~recipient ~binding =
            Result.map
              (fun (observation : Dispatch.observation) ->
                { observation with
                  activity = Some { closed = true; fingerprint = "closed"; now = 100. } })
              (hooks.read ~recipient ~binding)
          in
          ok (Dispatch.poll { hooks with read = closed_read } store sub);
          let tick () =
            ok (Dispatch.poll ~now:(fun () -> 160.)
                  { hooks with read = retry_read } store sub)
          in
          tick ();
          Alcotest.(check int)
            "two messages, no retry while uncertain" 2 (List.length !sent);
          receipt := Dispatch.Accepted;
          tick ();
          Alcotest.(check int)
            "reconciled" 0
            (List.length (ok (claimed store watch)));
          let read_revoked ~recipient:_ ~binding:_ =
            allow := false;
            Ok { Dispatch.events = [ occurrence "new-after-revoke" ]; display_title = None; activity = None; signals = [] }
          in
          match Dispatch.poll ~now:(fun () -> 3700.) { hooks with read = read_revoked } store sub with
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
        ok (watch_of store ~recipient:owner ~binding:"repo/pr:17" ~baseline:[])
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
        ok (watch_of store ~recipient:owner ~binding:"repo/pr:17" ~baseline:[])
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

let recover_separate_wake_batches () =
  with_path (fun path ->
      let owner = recipient 1. in
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () ->
          let watch = ok (watch_of store ~recipient:owner ~binding:"repo/pr:17" ~baseline:[]) in
          ok (decide_notices store watch ~allow:true);
          let reserve now =
            match ok (claim_notice_wake store watch ~now) with
            | Some (head, ids, _) -> head, ids
            | None -> Alcotest.fail "expected a wake batch"
          in
          let add_and_reserve now prefix =
            ok (observe store watch [ occurrence (prefix ^ "-one"); occurrence (prefix ^ "-two") ]);
            List.iter
              (fun delivery ->
                Alcotest.(check bool) "the notice was accepted" true
                  (ok (claim store watch delivery) && ok (accept_notice store watch delivery)))
              (ok (pending store watch));
            let head, ids = reserve now in
            Alcotest.(check int) "two notices first reserved together" 2 (List.length ids);
            head, ids
          in
          let first = add_and_reserve 100. "first" in
          let second = add_and_reserve 160. "second" in
          let now = 160. +. wake_claim_lease_seconds in
          let check = Alcotest.(check (pair string (list string))) in
          check "oldest batch retains its head and members" first (reserve now);
          check "the other batch retains its own head and members" second (reserve now)))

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
      (* The store keeps the migrated watch active: revoking watches without a
         grant is the runtime's boot reconciliation. *)
      let watch =
        match ok (subscriptions store) with
        | [ { watch; binding = "repo/pr:17"; _ } ] -> watch
        | _ -> Alcotest.fail "migrated watch was not found"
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
        ok (watch_of store ~recipient:owner ~binding:"repo/pr:17" ~baseline:[])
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

let binding = "https://github.com/example/project/pull/42"

let awaiting_id = function
  | Awaiting_owner grant -> grant.request_id
  | Allowed _ -> Alcotest.fail "unexpected grant"
  | Refused -> Alcotest.fail "unexpected refusal"

let is_refused = function Refused -> true | Awaiting_owner _ | Allowed _ -> false

let with_store f =
  with_path (fun path ->
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () -> f path store))

(* Approve, register, stop: the compare-and-set decisions; a stopped watch
   stays listed, to be resumed. *)
let grant_lifecycle () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let ask ?(auto = false) () =
        ok (request store ~recipient:owner ~binding ~auto ~now:10.)
      in
      let id = awaiting_id (ask ()) in
      Alcotest.(check bool) "random 128-bit hex id" true
        (String.length id = 32
        && String.for_all (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false) id);
      Alcotest.(check string) "a pending pair answers the same request" id
        (awaiting_id (ask ()));
      Alcotest.(check (list string)) "one pending request" [ id ]
        (List.map (fun g -> g.grant_id) (ok (requests store)));
      Alcotest.(check bool) "no watch before the decision" true
        (register store ~recipient:owner ~binding ~baseline:[] = Error Revoked);
      Alcotest.(check bool) "nothing is authorized while pending" true
        (ok (granted store ~recipient:owner ~binding) = None);
      Alcotest.(check bool) "unknown id is not decided" true
        (ok (decide store ~id:(String.make 32 'f') ~allow:true ~now:11.) = None);
      Alcotest.(check bool) "malformed id is not decided" true
        (ok (decide store ~id:"../x" ~allow:true ~now:11.) = None);
      (match ok (decide store ~id ~allow:true ~now:11.) with
      | Some { state = `Granted; automatic = false; incarnation; request = r; _ }
        when Mesh_mail_ids.Identity.equal incarnation owner && r = binding -> ()
      | _ -> Alcotest.fail "expected a manual grant");
      Alcotest.(check bool) "a second decision changes nothing" true
        (ok (decide store ~id ~allow:false ~now:12.) = None);
      Alcotest.(check (list string)) "no pending request left" []
        (List.map (fun g -> g.grant_id) (ok (requests store)));
      (match ask () with
      | Allowed { grant_id; state = `Granted; _ } when grant_id = id -> ()
      | _ -> Alcotest.fail "a granted pair is allowed");
      (match ok (displays store ~recipient:owner) with
      | [ { url; grant_ref; stopped = false; watching = false; cached = None; _ } ]
        when url = binding && grant_ref = id -> ()
      | _ -> Alcotest.fail "a grant whose baseline is not stored yet is listed, not watching yet");
      let watch = ok (register store ~recipient:owner ~binding ~baseline:[]) in
      Alcotest.(check bool) "find the granted watch" true
        (ok (find store ~recipient:owner ~binding) = `Watching watch);
      (match ok (displays store ~recipient:owner) with
      | [ { url; grant_ref; auto = false; stopped = false; watching = true; cached = None } ]
        when url = binding && grant_ref = id -> ()
      | _ -> Alcotest.fail "display carries the grant id, watching");
      Alcotest.(check bool) "an unknown grant is not revoked" true
        (ok (revoke_grant store ~id:(String.make 32 'f') ~now:13.) = None);
      (match ok (revoke_grant store ~id ~now:13.) with
      | Some { state = `Revoked; _ } -> ()
      | _ -> Alcotest.fail "expected a revocation");
      Alcotest.(check bool) "revocation is compare-and-set" true
        (ok (revoke_grant store ~id ~now:14.) = None);
      Alcotest.(check int) "the watch is stopped with the grant" 0
        (List.length (ok (subscriptions store)));
      Alcotest.(check bool) "a stopped watch takes no events" true
        (observe store watch [ occurrence "late" ] = Error Revoked);
      (match ok (displays store ~recipient:owner) with
      | [ { url; grant_ref; auto = false; stopped = true; _ } ]
        when url = binding && grant_ref = id -> ()
      | _ -> Alcotest.fail "a stopped watch stays listed, marked stopped");
      Alcotest.(check bool) "it can be resumed" true
        (ok (resumable store ~id) <> None);
      Alcotest.(check bool) "no watch while stopped" true
        (register store ~recipient:owner ~binding ~baseline:[] = Error Revoked);
      Alcotest.(check bool) "nothing to find while stopped" true
        (find store ~recipient:owner ~binding = Error Revoked);
      let other = recipient 2. in
      Alcotest.(check bool) "a new incarnation may ask again" true
        (match ok (request store ~recipient:other ~binding ~auto:false ~now:15.) with
        | Awaiting_owner g -> g.grant_id <> id
        | Allowed _ | Refused -> false))

(* A refusal is reported once, then the pair may be asked again; an
   unreported refusal is reported before any automatic grant. *)
let refusal_reported_once () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let ask auto = ok (request store ~recipient:owner ~binding ~auto ~now:10.) in
      let first = awaiting_id (ask false) in
      (match ok (decide store ~id:first ~allow:false ~now:11.) with
      | Some { state = `Refused; _ } -> ()
      | _ -> Alcotest.fail "expected a refusal");
      Alcotest.(check bool) "refused pair has no watch" true
        (register store ~recipient:owner ~binding ~baseline:[] = Error Revoked);
      Alcotest.(check bool) "refusal reported" true (is_refused (ask false));
      let second = awaiting_id (ask false) in
      Alcotest.(check bool) "asked again with a new id" true (first <> second);
      ignore (ok (decide store ~id:second ~allow:false ~now:12.));
      Alcotest.(check bool) "an unreported refusal comes before auto-approve" true
        (is_refused (ask true));
      match ask true with
      | Allowed { state = `Granted; automatic = true; _ } -> ()
      | _ -> Alcotest.fail "then auto-approve grants")

let auto_approve () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      (match ok (request store ~recipient:owner ~binding ~auto:true ~now:10.) with
      | Allowed { automatic = true; state = `Granted; _ } -> ()
      | _ -> Alcotest.fail "unknown pair granted automatically");
      let other = "https://github.com/example/project/pull/43" in
      let id = awaiting_id (ok (request store ~recipient:owner ~binding:other ~auto:false ~now:10.)) in
      (match ok (request store ~recipient:owner ~binding:other ~auto:true ~now:11.) with
      | Allowed { grant_id; automatic = true; _ } when grant_id = id -> ()
      | _ -> Alcotest.fail "a pending pair is granted automatically");
      Alcotest.(check bool) "nothing left to decide" true
        (ok (decide store ~id ~allow:false ~now:12.) = None);
      Alcotest.(check int) "both granted" 2 (List.length (ok (grants store)));
      (* the setting turned off later: the automatic grant stays *)
      match ok (request store ~recipient:owner ~binding ~auto:false ~now:13.) with
      | Allowed { automatic = true; _ } -> ()
      | _ -> Alcotest.fail "an automatic grant stays granted")

let pending_caps () =
  with_store (fun _ store ->
      let ask stamp n =
        request store ~recipient:(recipient stamp)
          ~binding:(Printf.sprintf "https://github.com/example/project/pull/%d" n)
          ~auto:false ~now:10.
      in
      let first = awaiting_id (ok (ask 1. 1)) in
      for n = 2 to 8 do ignore (awaiting_id (ok (ask 1. n))) done;
      Alcotest.(check bool) "ninth pending request of one incarnation" true
        (ask 1. 9 = Error Limit);
      Alcotest.(check string) "an existing request still answers" first
        (awaiting_id (ok (ask 1. 1)));
      Alcotest.(check bool) "an automatic grant is not capped" true
        (match request store ~recipient:(recipient 1.)
                 ~binding:"https://github.com/example/project/pull/9" ~auto:true ~now:10. with
        | Ok (Allowed _) -> true
        | _ -> false);
      for stamp = 2 to 8 do
        for n = 1 to 8 do ignore (awaiting_id (ok (ask (float_of_int stamp) n))) done
      done;
      Alcotest.(check int) "64 pending" 64 (List.length (ok (requests store)));
      Alcotest.(check bool) "65th pending request in all" true (ask 9. 1 = Error Limit);
      Alcotest.(check int) "nothing evicted" 64 (List.length (ok (requests store)));
      Alcotest.(check string) "oldest kept" first
        (List.hd (ok (requests store))).grant_id;
      ignore (ok (decide store ~id:first ~allow:true ~now:11.));
      Alcotest.(check bool) "a decision frees a place" true
        (match ask 9. 1 with Ok (Awaiting_owner _) -> true | _ -> false))

(* EC-2: two handles asking for the same pair see one row. *)
let one_row_per_pair () =
  with_path (fun path ->
      let a = ok (open_store path) and b = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close a; close b) (fun () ->
          let ask store = awaiting_id (ok (request store ~recipient:(recipient 1.) ~binding ~auto:false ~now:1.)) in
          let first = ask a in
          Alcotest.(check string) "same request through another handle" first (ask b);
          Alcotest.(check int) "one row" 1 (List.length (ok (requests b)))))

let purge_absent_incarnations () =
  with_store (fun _ store ->
      let live = recipient 1. and dead = recipient 2. in
      let watched who = ok (watch_of store ~recipient:who ~binding ~baseline:[]) in
      let kept = watched live and gone = watched dead in
      let waiting = awaiting_id (ok (request store ~recipient:dead
          ~binding:"https://github.com/example/project/pull/7" ~auto:false ~now:2.)) in
      let limited_binding = "https://github.com/example/project/pull/8" in
      let limited = ok (watch_of store ~recipient:dead ~binding:limited_binding ~baseline:[]) in
      ok (stop_at_limit store limited);
      let removed =
        ok (purge_absent store ~present:(Mesh_mail_ids.Identity.equal live))
      in
      Alcotest.(check int) "the dead incarnation's grants are returned for disconnection" 3
        (List.length removed);
      Alcotest.(check bool) "the limit-stopped binding is included" true
        (List.exists (fun (g : grant) -> g.request = limited_binding && g.state = `Revoked) removed);
      Alcotest.(check bool) "returned rows are all from the dead incarnation" true
        (List.for_all (fun (g : grant) -> Mesh_mail_ids.Identity.equal g.incarnation dead) removed);
      Alcotest.(check bool) "purged limit notices cannot be read or woken" true
        (ok (limit_notices store ~recipient:dead) = [] && ok (limit_subscriptions store) = []);
      Alcotest.(check bool) "its pending request is gone" true
        (ok (awaiting store ~id:waiting) = None);
      Alcotest.(check bool) "its watch is revoked" true
        (observe store gone [] = Error Revoked);
      ok (observe store kept []);
      Alcotest.(check int) "the live watch stays" 1 (List.length (ok (subscriptions store)));
      Alcotest.(check bool) "the live grant stays" true
        (ok (granted store ~recipient:live ~binding) <> None);
      Alcotest.(check int) "nothing else to purge" 0
        (List.length (ok (purge_absent store ~present:(Mesh_mail_ids.Identity.equal live)))))

(* AC-12: a populated version 2 store (two watches, events, an unread notice
   and titles keyed on a former credential digest) migrates to version 3; boot
   reconciliation revokes its watches; the same incarnation can then be
   granted and watched again. *)
let migrate_v2_store () =
  with_path (fun path ->
      let fd = Unix.openfile path [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL ] 0o600 in
      Unix.close fd;
      let owner = recipient 1. in
      let sha parts =
        Digestif.SHA256.(Yojson.Safe.to_string (`List parts) |> digest_string |> to_hex)
      in
      let recipient_key =
        sha [ `String (Mesh_mail_ids.Name.to_string owner.name);
              `Float (Mesh_mail_ids.Stamp.to_float owner.created);
              `String owner.agent ]
      in
      let identity = Yojson.Safe.to_string (Mesh_mail_ids.Identity.to_json owner) in
      let old_watch b = sha [ `String recipient_key; `String b ] in
      let second = "https://gitlab.example/group/repo/-/merge_requests/3" in
      let w1 = old_watch binding and w2 = old_watch second in
      let row w b =
        Printf.sprintf
          "INSERT INTO watches VALUES ('%s',1,'%s','%s','%s',1); INSERT INTO \
           events VALUES ('%s','seen','Seen',3); INSERT INTO events VALUES \
           ('%s','new','New comment',2); INSERT INTO notices(id,watch,key) \
           VALUES ('%s','%s','new'); INSERT INTO watch_titles VALUES \
           ('%s','%s','Old title');"
          w identity recipient_key b w w (sha [ `String w; `String "new" ]) w w
          (String.make 64 'd')
      in
      let db = Sqlite3.db_open path in
      let setup =
        "CREATE TABLE watches (id TEXT PRIMARY KEY, active INTEGER NOT NULL, \
         recipient TEXT NOT NULL, recipient_key TEXT NOT NULL, binding TEXT NOT \
         NULL, notice_consent INTEGER NOT NULL DEFAULT 0); CREATE TABLE events \
         (watch TEXT NOT NULL REFERENCES watches(id), key TEXT NOT NULL, message \
         TEXT NOT NULL, state INTEGER NOT NULL, PRIMARY KEY (watch,key)); CREATE \
         TABLE notices (id TEXT PRIMARY KEY, watch TEXT NOT NULL, key TEXT NOT \
         NULL, acknowledged INTEGER NOT NULL DEFAULT 0, wake_claimed INTEGER NOT \
         NULL DEFAULT 0, wake_claimed_until REAL NOT NULL DEFAULT 0, \
         wake_claim_token TEXT NOT NULL DEFAULT '', wake_claim_generation \
         INTEGER NOT NULL DEFAULT 0, FOREIGN KEY (watch,key) REFERENCES \
         events(watch,key)); CREATE TABLE watch_titles (watch TEXT PRIMARY KEY \
         REFERENCES watches(id), grant_key TEXT NOT NULL, title TEXT NOT NULL);"
        ^ row w1 binding ^ row w2 second ^ "PRAGMA user_version=2"
      in
      Alcotest.(check bool) "version 2 fixture" true
        (Sqlite3.Rc.is_success (Sqlite3.exec db setup));
      Alcotest.(check bool) "fixture closed" true (Sqlite3.db_close db);
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () ->
          let value sql =
            let db = Sqlite3.db_open path in
            Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) (fun () ->
                let result = ref [] in
                ignore (Sqlite3.exec_not_null_no_headers db sql ~cb:(fun row ->
                    result := row.(0) :: !result));
                !result)
          in
          Alcotest.(check (list string)) "version 10" [ "10" ] (value "PRAGMA user_version");
          Alcotest.(check (list string)) "titles cleared" [ "0" ]
            (value "SELECT count(*) FROM watch_titles");
          Alcotest.(check (list string)) "no grant migrated" [ "0" ]
            (value "SELECT count(*) FROM grants");
          Alcotest.(check int) "both watches survive the migration itself" 2
            (List.length (ok (subscriptions store)));
          Alcotest.(check bool) "no display without a grant" true
            (ok (displays store ~recipient:owner) = []);
          List.iter
            (fun sub ->
              Alcotest.(check bool) "migrated watch starts due" true
                (ok (due store sub.watch ~now:0.)))
            (ok (subscriptions store));
          ok (revoke_ungranted store);
          Alcotest.(check int) "boot reconciliation revokes them" 0
            (List.length (ok (subscriptions store)));
          Alcotest.(check int) "their notices are hidden" 0
            (List.length (ok (notices store ~recipient:owner)));
          let request_id = awaiting_id (ok (request store ~recipient:owner ~binding ~auto:false ~now:5.)) in
          ignore (ok (decide store ~id:request_id ~allow:true ~now:6.));
          let fresh = ok (register store ~recipient:owner ~binding ~baseline:[ occurrence "seen" ]) in
          Alcotest.(check bool) "a new grant gets a new watch" true (id fresh <> w1);
          ok (revoke_ungranted store);
          Alcotest.(check int) "a granted watch survives reconciliation" 1
            (List.length (ok (subscriptions store)))))

(* Granted rows are capped like pending ones: auto-approve stores a grant
   before any forge read, so a run of failing baselines cannot grow the
   table without bound. *)
let grant_caps () =
  with_store (fun _ store ->
      let ask stamp n =
        request store ~recipient:(recipient stamp)
          ~binding:(Printf.sprintf "https://github.com/example/project/pull/%d" n)
          ~auto:true ~now:10.
      in
      let per = Int64.to_int max_grants_per_recipient in
      for n = 1 to per do
        match ask 1. n with Ok (Allowed _) -> () | _ -> Alcotest.fail "granted"
      done;
      Alcotest.(check bool) "one more automatic grant for the incarnation" true
        (ask 1. (per + 1) = Error Limit);
      (match ask 1. 1 with
      | Ok (Allowed _) -> ()
      | _ -> Alcotest.fail "an existing grant still answers");
      let incarnations = Int64.to_int max_grants / per in
      for stamp = 2 to incarnations do
        for n = 1 to per do ignore (ok (ask (float_of_int stamp) n)) done
      done;
      Alcotest.(check bool) "one more grant in all" true
        (ask (float_of_int (incarnations + 1)) 1 = Error Limit);
      Alcotest.(check bool) "nor a pending request" true
        (request store ~recipient:(recipient (float_of_int (incarnations + 1)))
           ~binding ~auto:false ~now:10.
         = Error Limit);
      let first = Option.get (ok (granted store ~recipient:(recipient 1.)
          ~binding:"https://github.com/example/project/pull/1")) in
      ignore (ok (revoke_grant store ~id:first.grant_id ~now:11.));
      Alcotest.(check bool) "a revocation frees a place" true
        (match ask (float_of_int (incarnations + 1)) 1 with
         | Ok (Allowed _) -> true
         | _ -> false))

(* Stopped watches are kept until the table is full; the oldest then make
   room, with their events and notices. An evicted watch can no longer be
   resumed from Session Info; its grant row stays stopped, so the agent's new
   request waits for the owner, and an approval brings a fresh watch. *)
let revoked_watches_evicted () =
  with_store (fun path store ->
      let per = Int64.to_int max_grants_per_recipient in
      let total = 128 in
      let pair i =
        ( recipient (float_of_int (1 + (i / per))),
          Printf.sprintf "https://github.com/example/project/pull/%d" (i mod per) )
      in
      let stopped =
        List.init total (fun i ->
            let who, b = pair i in
            let w = ok (watch_of store ~recipient:who ~binding:b
                ~baseline:[ { key = "seen"; text = "Seen" } ]) in
            let g = Option.get (ok (granted store ~recipient:who ~binding:b)) in
            ignore (ok (revoke_grant store ~id:g.grant_id ~now:11.));
            (w, g))
      in
      let watches = List.map fst stopped in
      let rows sql =
        let db = Sqlite3.db_open path in
        Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) (fun () ->
            let n = ref 0 in
            ignore (Sqlite3.exec_no_headers db sql ~cb:(fun r ->
                n := int_of_string (Option.get r.(0))));
            !n)
      in
      Alcotest.(check int) "all revoked watches kept" total
        (rows "SELECT count(*) FROM watches");
      let who = recipient 99. in
      ignore (ok (watch_of store ~recipient:who ~binding ~baseline:[]));
      Alcotest.(check int) "the table stays bounded" total
        (rows "SELECT count(*) FROM watches");
      let oldest = id (List.hd watches) in
      Alcotest.(check int) "the oldest revoked watch is gone" 0
        (rows (Printf.sprintf "SELECT count(*) FROM watches WHERE id='%s'" oldest));
      Alcotest.(check int) "with its events" 0
        (rows (Printf.sprintf "SELECT count(*) FROM events WHERE watch='%s'" oldest));
      let evicted = snd (List.hd stopped) and kept = snd (List.nth stopped 1) in
      let owner = evicted.incarnation in
      let listed g =
        List.exists (fun d -> d.grant_ref = g.grant_id && d.stopped)
          (ok (displays store ~recipient:owner))
      in
      Alcotest.(check bool) "the evicted watch leaves Session Info" false (listed evicted);
      Alcotest.(check bool) "a kept stopped watch stays listed" true (listed kept);
      Alcotest.(check bool) "the evicted watch cannot be resumed" true
        (ok (resumable store ~id:evicted.grant_id) = None
         && ok (resume_grant store ~id:evicted.grant_id ~now:12.) = None);
      Alcotest.(check int) "its grant row stays stopped" 1
        (rows (Printf.sprintf "SELECT count(*) FROM grants WHERE id='%s' AND state='revoked'"
                 evicted.grant_id));
      (match ok (request store ~recipient:owner ~binding:evicted.request ~auto:true ~now:13.) with
      | Awaiting_owner g when g.grant_id = evicted.grant_id ->
          ignore (ok (decide store ~id:g.request_id ~allow:true ~now:14.))
      | _ -> Alcotest.fail "a new request waits for the owner, even with auto-approve");
      let fresh =
        ok (register store ~recipient:owner ~binding:evicted.request ~baseline:[])
      in
      Alcotest.(check bool) "an approval brings an active watch" true
        (List.exists (fun s -> id s.watch = id fresh) (ok (subscriptions store)));
      Alcotest.(check int) "the table stays bounded" total
        (rows "SELECT count(*) FROM watches"))

(* A resumed watch waits, inactive, for its fresh baseline: a new watch
   makes room with the next oldest stopped watch, and the resumed one keeps
   its history. *)
let resumed_watch_kept () =
  with_store (fun path store ->
      let per = Int64.to_int max_grants_per_recipient in
      let pair i =
        ( recipient (float_of_int (1 + (i / per))),
          Printf.sprintf "https://github.com/example/project/pull/%d" (i mod per) )
      in
      let stopped =
        List.init 128 (fun i ->
            let who, b = pair i in
            ignore (ok (watch_of store ~recipient:who ~binding:b
                ~baseline:[ { key = "seen"; text = "Seen" } ]));
            let g = Option.get (ok (granted store ~recipient:who ~binding:b)) in
            ignore (ok (revoke_grant store ~id:g.grant_id ~now:11.));
            g)
      in
      let rows sql =
        let db = Sqlite3.db_open path in
        Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) (fun () ->
            let n = ref 0 in
            ignore (Sqlite3.exec_no_headers db sql ~cb:(fun r ->
                n := int_of_string (Option.get r.(0))));
            !n)
      in
      let resumed = List.hd stopped and next = List.nth stopped 1 in
      ignore (ok (resume_grant store ~id:resumed.grant_id ~now:12.));
      ignore (ok (watch_of store ~recipient:(recipient 99.) ~binding ~baseline:[]));
      Alcotest.(check int) "the table stays bounded" 128 (rows "SELECT count(*) FROM watches");
      Alcotest.(check bool) "the next oldest stopped watch made room" true
        (ok (resumable store ~id:next.grant_id) = None);
      Alcotest.(check int) "the resumed watch keeps its history" 1
        (rows
           (Printf.sprintf
              "SELECT count(*) FROM events e JOIN watches w ON w.id=e.watch WHERE \
               w.grant_id='%s'"
              resumed.grant_id));
      ignore (ok (register store ~recipient:resumed.incarnation ~binding:resumed.request
            ~baseline:[ { key = "seen"; text = "Seen" }; occurrence "during" ]));
      Alcotest.(check int) "and is active again with it" 2
        (rows
           (Printf.sprintf
              "SELECT count(*) FROM events e JOIN watches w ON w.id=e.watch WHERE \
               w.grant_id='%s' AND w.active=1"
              resumed.grant_id)))

(* A grant whose baseline read failed stays listed, to be stopped, and is
   marked not watching yet until a register stores the watch. *)
let failed_baseline_listed () =
  let module Dispatch = Mesh_watch_dispatch in
  with_store (fun _ store ->
      let owner = recipient 1. in
      let hooks read : Dispatch.hooks =
        {
          blocking = (fun f -> f ());
          authorize = (fun ~recipient:_ ~binding:_ -> true);
          read;
          deliver = (fun _ _ -> Dispatch.Unknown);
          receipt = (fun _ _ -> Dispatch.Unknown);
        }
      in
      let id = (grant_pair store owner binding).grant_id in
      (match Dispatch.register (hooks (fun ~recipient:_ ~binding:_ -> Error ())) store
               ~recipient:owner ~binding with
      | Error Forge_failed -> ()
      | _ -> Alcotest.fail "the baseline read fails");
      (match ok (displays store ~recipient:owner) with
      | [ { grant_ref; stopped = false; watching = false; _ } ] when grant_ref = id -> ()
      | _ -> Alcotest.fail "the failed-baseline grant is listed, not watching yet");
      ignore (ok (Dispatch.register
                    (hooks (fun ~recipient:_ ~binding:_ ->
                         Ok { Dispatch.events = []; display_title = None; activity = None; signals = [] }))
                    store ~recipient:owner ~binding));
      (match ok (displays store ~recipient:owner) with
      | [ { grant_ref; watching = true; _ } ] when grant_ref = id -> ()
      | _ -> Alcotest.fail "watching once the retry stored the watch"))

(* The owner resumes a stopped watch: a manual grant at once, the watch
   reactivated by the next register with a fresh baseline, so what happened
   during the pause is not delivered. *)
let stop_and_resume () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let grant = grant_pair store owner binding in
      let watch = ok (register store ~recipient:owner ~binding ~baseline:[ occurrence "seen" ]) in
      ok (observe store watch [ occurrence "seen"; occurrence "before" ]);
      let id = grant.grant_id in
      Alcotest.(check bool) "an active grant is not resumable" true
        (ok (resume_grant store ~id ~now:2.) = None);
      ignore (ok (revoke_grant store ~id ~now:3.));
      Alcotest.(check bool) "an unknown id is not resumed" true
        (ok (resume_grant store ~id:(String.make 32 'f') ~now:4.) = None);
      Alcotest.(check bool) "a malformed id is not resumed" true
        (ok (resume_grant store ~id:"../x" ~now:4.) = None);
      (match ok (resume_grant store ~id ~now:4.) with
      | Some { state = `Granted; automatic = false; grant_id; _ } when grant_id = id -> ()
      | _ -> Alcotest.fail "expected a manual grant");
      Alcotest.(check bool) "resume is compare-and-set" true
        (ok (resume_grant store ~id ~now:5.) = None);
      Alcotest.(check bool) "the pair is granted again" true
        (ok (granted store ~recipient:owner ~binding) <> None);
      Alcotest.(check bool) "no active watch before the baseline" true
        ((match ok (find store ~recipient:owner ~binding) with
          | `Approved _ -> true
          | `Watching _ -> false)
         && ok (subscriptions store) = []);
      (match ok (displays store ~recipient:owner) with
      | [ { stopped = false; watching = false; grant_ref; _ } ] when grant_ref = id -> ()
      | _ -> Alcotest.fail "listed while its baseline is read, not watching yet");
      let resumed =
        ok (register store ~recipient:owner ~binding
              ~baseline:[ occurrence "seen"; occurrence "before"; occurrence "during" ])
      in
      Alcotest.(check string) "the same watch is reactivated" (Mesh_watch_store.id watch) (Mesh_watch_store.id resumed);
      Alcotest.(check int) "one active watch" 1 (List.length (ok (subscriptions store)));
      ok (observe store resumed
            [ occurrence "seen"; occurrence "before"; occurrence "during"; occurrence "after" ]);
      Alcotest.(check (list string)) "the pause is not replayed; earlier events stay"
        [ "before"; "after" ]
        (List.map (fun d -> d.event.key) (ok (pending store resumed)));
      (match ok (displays store ~recipient:owner) with
      | [ { stopped = false; auto = false; watching = true; grant_ref; _ } ] when grant_ref = id -> ()
      | _ -> Alcotest.fail "listed as an active, manual watch");
      (* resuming is capped like any grant *)
      ignore (ok (revoke_grant store ~id ~now:6.));
      for n = 1 to Int64.to_int max_grants_per_recipient do
        ignore (grant_pair store owner (Printf.sprintf "https://github.com/example/other/pull/%d" n))
      done;
      Alcotest.(check bool) "no resume beyond the grant cap" true
        (resume_grant store ~id ~now:7. = Error Limit);
      Alcotest.(check bool) "the watch stays resumable" true
        (ok (resumable store ~id) <> None))

(* A baseline read or a poll that straddles a stop and a resume commits
   nothing into the resumed watch: only the read started by the latest
   resume reactivates it, and a poll of the earlier activation records no
   event and no title. *)
let stale_activation () =
  let module Dispatch = Mesh_watch_dispatch in
  with_store (fun _ store ->
      let owner = recipient 1. in
      let title t = { grant = "g"; title = t } in
      let observation ?(display_title : display_title option) events =
        Ok { Dispatch.events; display_title; activity = None; signals = [] }
      in
      let hooks ~read : Dispatch.hooks =
        {
          blocking = (fun f -> f ());
          authorize = (fun ~recipient:_ ~binding:_ -> true);
          read;
          deliver = (fun _ _ -> Dispatch.Unknown);
          receipt = (fun _ _ -> Dispatch.Unknown);
        }
      in
      let gid = (grant_pair store owner binding).grant_id in
      let watch =
        ok (Dispatch.register (hooks ~read:(fun ~recipient:_ ~binding:_ ->
            observation [ occurrence "seen" ])) store ~recipient:owner ~binding)
      in
      let stop_and_resume now =
        ignore (ok (revoke_grant store ~id:gid ~now));
        ignore (ok (resume_grant store ~id:gid ~now:(now +. 0.5)))
      in
      stop_and_resume 2.;
      (* the resume's read returns, then the owner stops and resumes again
         and a comment is made during that pause *)
      let stale ~recipient:_ ~binding:_ =
        stop_and_resume 3.;
        observation ~display_title:(title "before") [ occurrence "seen" ]
      in
      (match Dispatch.register (hooks ~read:stale) store ~recipient:owner ~binding with
      | Error (Storage Revoked) -> ()
      | _ -> Alcotest.fail "a baseline of an earlier activation is refused");
      Alcotest.(check int) "the watch stays inactive" 0 (List.length (ok (subscriptions store)));
      let resumed =
        ok (Dispatch.register (hooks ~read:(fun ~recipient:_ ~binding:_ ->
            observation ~display_title:(title "after")
              [ occurrence "seen"; occurrence "during" ])) store ~recipient:owner ~binding)
      in
      Alcotest.(check string) "the latest resume reactivates the same watch" (id watch) (id resumed);
      ok (observe ~display_title:(title "after") store resumed
            [ occurrence "seen"; occurrence "during" ]);
      Alcotest.(check (list string)) "the comment of the pause is not delivered" []
        (List.map (fun d -> d.event.key) (ok (pending store resumed)));
      (* a handle of the earlier activation *)
      Alcotest.(check bool) "an earlier activation records nothing" true
        (observe ~display_title:(title "stale") store watch [ occurrence "old" ] = Error Revoked
         && pending store watch = Error Revoked);
      (match ok (displays store ~recipient:owner) with
      | [ { cached = Some { title = "after"; _ }; _ } ] -> ()
      | _ -> Alcotest.fail "the title of the latest activation stays");
      (* a poll that straddles a stop and a resume *)
      let sub =
        match ok (subscriptions store) with [ sub ] -> sub | _ -> Alcotest.fail "one watch"
      in
      let straddling ~recipient:_ ~binding:_ =
        stop_and_resume 4.;
        ignore (ok (register store ~recipient:owner ~binding ~display_title:{ grant = "g"; title = "fresh" }
                      ~baseline:[ occurrence "seen"; occurrence "during" ]));
        observation ~display_title:(title "stale") [ occurrence "seen"; occurrence "late" ]
      in
      (match Dispatch.poll (hooks ~read:straddling) store sub with
      | Error (Storage Revoked) -> ()
      | _ -> Alcotest.fail "a poll of an earlier activation is refused");
      let current =
        match ok (subscriptions store) with [ sub ] -> sub.watch | _ -> Alcotest.fail "one watch"
      in
      Alcotest.(check (list string)) "it recorded no event" []
        (List.map (fun d -> d.event.key) (ok (pending store current)));
      (match ok (displays store ~recipient:owner) with
      | [ { cached = Some { title = "fresh"; _ }; _ } ] -> ()
      | _ -> Alcotest.fail "nor its title"))

(* The agent asks again for a stopped watch: a pending request for the owner,
   never granted automatically. An approval resumes it with a fresh
   baseline; a refusal is reported once and keeps the watch stopped, so the
   next request waits for the owner again. *)
let request_after_stop () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let ask ?(now = 10.) auto = ok (request store ~recipient:owner ~binding ~auto ~now) in
      let id = (grant_pair store owner binding).grant_id in
      let watch = ok (register store ~recipient:owner ~binding ~baseline:[ occurrence "seen" ]) in
      (* another request waits for the owner since before the stop *)
      let other = "https://github.com/example/project/pull/43" in
      let earlier =
        awaiting_id (ok (request store ~recipient:owner ~binding:other ~auto:false ~now:10.5))
      in
      ignore (ok (revoke_grant store ~id ~now:11.));
      let first = awaiting_id (ask ~now:12. true) in
      Alcotest.(check bool) "a pending request, with auto-approve on, under a new id" true
        (first <> id);
      Alcotest.(check string) "still the same request when asked again" first
        (awaiting_id (ask ~now:13. true));
      Alcotest.(check (list string)) "listed for the owner, by the time it was made"
        [ earlier; first ]
        (List.map (fun g -> g.request_id) (ok (requests store)));
      Alcotest.(check (list (float 0.))) "the time of the request made again" [ 10.5; 12. ]
        (List.map (fun g -> g.requested) (ok (requests store)));
      Alcotest.(check bool) "the grant id is not a request id" true
        (ok (awaiting store ~id) = None && ok (decide store ~id ~allow:true ~now:12.) = None);
      Alcotest.(check bool) "no longer a stopped row of Session Info" true
        (ok (displays store ~recipient:owner) = []
         && ok (resumable store ~id) = None);
      (match ok (decide store ~id:first ~allow:true ~now:14.) with
      | Some { state = `Granted; automatic = false; grant_id; _ } when grant_id = id -> ()
      | _ -> Alcotest.fail "the owner approves");
      let resumed =
        ok (register store ~recipient:owner ~binding ~baseline:[ occurrence "seen"; occurrence "during" ])
      in
      Alcotest.(check string) "the approval resumes the same watch" (Mesh_watch_store.id watch) (Mesh_watch_store.id resumed);
      Alcotest.(check (list string)) "with a fresh baseline" []
        (List.map (fun d -> d.event.key) (ok (pending store resumed)));
      (* stopped again, asked again: a decision for the earlier request does
         not apply to this one *)
      ignore (ok (revoke_grant store ~id ~now:15.));
      let second = awaiting_id (ask true) in
      Alcotest.(check bool) "a new request id" true (second <> first && second <> id);
      Alcotest.(check bool) "the earlier request id is decided no more" true
        (ok (decide store ~id:first ~allow:true ~now:16.) = None
         && ok (granted store ~recipient:owner ~binding) = None);
      (* refused: the stop stays *)
      (match ok (decide store ~id:second ~allow:false ~now:16.) with
      | Some { state = `Revoked; _ } -> ()
      | _ -> Alcotest.fail "the refusal keeps the watch stopped");
      Alcotest.(check bool) "a stopped row of Session Info again, resumable" true
        (List.exists (fun d -> d.grant_ref = id && d.stopped)
           (ok (displays store ~recipient:owner))
         && ok (resumable store ~id) <> None);
      Alcotest.(check bool) "the refusal is reported" true (is_refused (ask true));
      let third = awaiting_id (ask true) in
      Alcotest.(check bool) "then the next request waits for the owner, auto-approve on" true
        (third <> second);
      Alcotest.(check bool) "no grant, no active watch" true
        (ok (granted store ~recipient:owner ~binding) = None
         && ok (subscriptions store) = []);
      (* the owner may still approve it *)
      (match ok (decide store ~id:third ~allow:true ~now:17.) with
      | Some { state = `Granted; automatic = false; _ } -> ()
      | _ -> Alcotest.fail "the owner approves the new request");
      (* an unreported refusal is moot once the owner resumes *)
      ignore (ok (revoke_grant store ~id ~now:18.));
      let fourth = awaiting_id (ask true) in
      ignore (ok (decide store ~id:fourth ~allow:false ~now:19.));
      ignore (ok (resume_grant store ~id ~now:20.));
      (match ask true with
      | Allowed { grant_id; _ } when grant_id = id -> ()
      | _ -> Alcotest.fail "a resumed watch is granted, no refusal reported"))

(* A stopped watch asked again counts as a pending request. *)
let request_after_stop_capped () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let id = (grant_pair store owner binding).grant_id in
      ignore (ok (register store ~recipient:owner ~binding ~baseline:[]));
      ignore (ok (revoke_grant store ~id ~now:2.));
      for n = 1 to Int64.to_int max_pending_per_recipient do
        ignore (awaiting_id (ok (request store ~recipient:owner
          ~binding:(Printf.sprintf "https://github.com/example/other/pull/%d" n)
          ~auto:false ~now:3.)))
      done;
      Alcotest.(check bool) "beyond the pending cap" true
        (request store ~recipient:owner ~binding ~auto:true ~now:4. = Error Limit);
      Alcotest.(check bool) "the watch stays stopped and resumable" true
        (ok (resumable store ~id) <> None))

(* ------------------------------------------------- event history limit *)

(* As many events as one watch's history holds, or [~extra] more. *)
let too_many ?(extra = 1) prefix =
  List.init (Int64.to_int max_event_count + extra) (fun n ->
      occurrence (Printf.sprintf "%s-%d" prefix n))

let stop_text = limit_notice_text binding

let texts store owner = List.map (fun d -> d.event.text) (ok (notices store ~recipient:owner))

(* The row of a watch stopped at the limit: stopped, marked, not resumable. *)
let check_limit_stopped store owner id =
  (match ok (displays store ~recipient:owner) with
  | [ { grant_ref; stopped = true; watching = false; limit_reached = true; auto = false; _ } ]
    when grant_ref = id -> ()
  | _ -> Alcotest.fail "a stopped row marked limit reached");
  Alcotest.(check bool) "the grant is stopped, not granted" true
    (ok (granted store ~recipient:owner ~binding) = None);
  Alcotest.(check bool) "no active watch" true (ok (subscriptions store) = []);
  Alcotest.(check bool) "not resumable" true
    (ok (resumable store ~id) = None && ok (resume_grant store ~id ~now:50.) = None)

(* A first watch whose baseline alone is past the cap: the register answers
   [Limit], and the stop is recorded all the same, with an inactive watch row
   and no event, so that Session Info shows it and the agent reads why. *)
let limit_first_register () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let id = (grant_pair store owner binding).grant_id in
      Alcotest.(check bool) "the register answers limit" true
        (register store ~recipient:owner ~binding ~baseline:(too_many "base") = Error Limit);
      check_limit_stopped store owner id;
      Alcotest.(check (list string)) "one notice for the agent" [ stop_text ] (texts store owner);
      let stopped =
        match ok (limit_subscriptions store) with
        | [ sub ] -> sub
        | _ -> Alcotest.fail "the stopped watch may wake its agent"
      in
      (match ok (claim_notice_wake store stopped.watch ~now:100.) with
      | Some (_, [ _ ], _) -> ()
      | _ -> Alcotest.fail "a wake is reserved for the stop notice");
      let notice = List.hd (ok (notices store ~recipient:owner)) in
      Alcotest.(check bool) "acknowledged by the agent" true
        (ok (acknowledge_notice ~bindings:[] store ~recipient:owner ~id:notice.id));
      Alcotest.(check bool) "then gone, and no more wake" true
        (texts store owner = [] && ok (limit_subscriptions store) = []);
      (* asking again waits for the owner, auto-approve on *)
      let again = awaiting_id (ok (request store ~recipient:owner ~binding ~auto:true ~now:2.)) in
      (match ok (decide store ~id:again ~allow:true ~now:3.) with
      | Some { state = `Granted; _ } -> ()
      | _ -> Alcotest.fail "the owner approves again");
      (* approved, the baseline is still past the cap: stopped again, notified
         again *)
      Alcotest.(check bool) "the same limit stops it again" true
        (register store ~recipient:owner ~binding ~baseline:(too_many "base") = Error Limit);
      check_limit_stopped store owner id;
      Alcotest.(check (list string)) "one new notice" [ stop_text ] (texts store owner))

(* A watch the owner stopped then resumed, whose fresh baseline goes past the
   cap: the resume committed the grant earlier; the register stops it again,
   so no granted pair is left with an inactive watch. *)
let limit_resume () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let id = (grant_pair store owner binding).grant_id in
      let watch = ok (register store ~recipient:owner ~binding ~baseline:[ occurrence "seen" ]) in
      ok (observe store watch [ occurrence "seen"; occurrence "before" ]);
      ignore (ok (revoke_grant store ~id ~now:2.));
      ignore (ok (resume_grant store ~id ~now:3.));
      Alcotest.(check bool) "the resume answers limit" true
        (register store ~recipient:owner ~binding ~baseline:(too_many ~extra:0 "pause") = Error Limit);
      check_limit_stopped store owner id;
      Alcotest.(check (list string)) "the agent is told" [ stop_text ] (texts store owner);
      (* the baseline alone is within the cap, the history with it is not:
         nothing of it is kept, or the next baseline would not fit *)
      let again = awaiting_id (ok (request store ~recipient:owner ~binding ~auto:true ~now:4.)) in
      ignore (ok (decide store ~id:again ~allow:true ~now:5.));
      let resumed =
        ok (register store ~recipient:owner ~binding
              ~baseline:[ occurrence "seen"; occurrence "before"; occurrence "after" ])
      in
      Alcotest.(check (list string)) "a baseline within the cap watches again; the pending \
                                       event of before the stop stays" [ "before" ]
        (List.map (fun d -> d.event.key) (ok (pending store resumed)));
      (match ok (displays store ~recipient:owner) with
      | [ { watching = true; stopped = false; limit_reached = false; _ } ] -> ()
      | _ -> Alcotest.fail "watching again, no longer marked");
      Alcotest.(check (list string)) "the unread stop notice is still readable" [ stop_text ]
        (texts store owner))

(* A poll past the cap: the events pending before it are delivered, batch
   after batch, then the watch stops, with one notice for the agent. *)
let limit_poll () =
  let module Dispatch = Mesh_watch_dispatch in
  with_store (fun path store ->
      let owner = recipient 1. in
      let id = (grant_pair store owner binding).grant_id in
      let read = ref [] in
      let hooks : Dispatch.hooks =
        {
          blocking = (fun f -> f ());
          authorize = (fun ~recipient:_ ~binding:_ -> true);
          read = (fun ~recipient:_ ~binding:_ ->
            Ok { Dispatch.events = !read; display_title = None; activity = None; signals = [] });
          deliver = (fun _ _ -> Alcotest.fail "overflow used the ordinary delivery callback");
          receipt = (fun _ _ -> Dispatch.Unknown);
        }
      in
      let watch = ok (Dispatch.register hooks store ~recipient:owner ~binding) in
      ok (decide_notices store watch ~allow:true);
      let earlier = occurrence "already-in-inbox" in
      ok (observe store watch [ earlier ]);
      let prior = List.hd (ok (pending store watch)) in
      Alcotest.(check bool) "earlier notice was accepted" true
        (ok (claim store watch prior) && ok (accept_notice store watch prior));
      (match ok (claim_notice_wake store watch ~now:100.) with
      | Some (first, [ _ ], _) -> Alcotest.(check string) "older wake identity" prior.id first
      | _ -> Alcotest.fail "the earlier notice already woke the agent");
      let queued = List.init 70 (fun n -> occurrence (Printf.sprintf "queued-%d" n)) in
      ok (observe store watch queued);
      let claimed = ok (pending store watch) in
      List.iter (fun delivery -> ignore (ok (claim store watch delivery))) claimed;
      let sub = List.hd (ok (subscriptions store)) in
      read := too_many ~extra:0 "poll";
      (match Dispatch.poll hooks store sub with
      | Error (Storage Limit) -> ()
      | _ -> Alcotest.fail "the poll answers limit");
      check_limit_stopped store owner id;
      let reopened = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close reopened)
        (fun () -> check_limit_stopped reopened owner id);
      let terminal_wake =
        match ok (claim_notice_wake store watch ~now:221.) with
        | Some (id, [ notice ], _) when notice = id && id <> prior.id -> id
        | _ -> Alcotest.fail "the current terminal notice has a separate wake"
      in
      (* 70 queued events (more than one batch) and the stop notice, in order *)
      let rec read_all acc =
        match ok (notices store ~recipient:owner) with
        | [] -> List.rev acc
        | page ->
            List.iter
              (fun d ->
                if d.event.text = stop_text then
                  Alcotest.(check string) "terminal wake identifies the stop notice" d.id terminal_wake)
              page;
            List.iter
              (fun d -> ignore (ok (acknowledge_notice store ~recipient:owner ~id:d.id)))
              page;
            read_all (List.rev_append (List.map (fun d -> d.event.text) page) acc)
      in
      Alcotest.(check (list string)) "the queued events, then the stop notice"
        (List.map (fun o -> o.text) (earlier :: queued) @ [ stop_text ])
        (read_all []);
      Alcotest.(check bool) "stopped once: a later stop is refused" true
        (stop_at_limit store watch = Error Revoked
         && Dispatch.poll hooks store sub = Error (Storage Revoked)))

let limit_rollback_preserves_signal_observation () =
  let open Mesh_forge_signals in
  with_store (fun path store ->
      let owner = recipient 1. in
      let grant = grant_pair store owner binding in
      let head value =
        [ Head, [ { id = "head"; value; message = Some "Head commit changed" } ] ]
      in
      let activity = { now = 1.; closed = false; fingerprint = "before" } in
      let title = { grant = grant.grant_id; title = "Before" } in
      let watch =
        ok (register store ~recipient:owner ~binding ~activity ~display_title:title
              ~signals:(head "A") ~baseline:(too_many ~extra:(-1) "existing"))
      in
      let db = Sqlite3.db_open ~mode:`READONLY path in
      Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) (fun () ->
          let metadata () =
            let rows = ref [] in
            let result =
              Sqlite3.exec_no_headers db
                "SELECT snapshot,revision,fingerprint,next_poll,title, \
                 (SELECT count(*) FROM events WHERE key='would-fit-alone') FROM watches \
                 JOIN watch_signals ON watch_signals.watch=watches.id \
                 JOIN watch_titles ON watch_titles.watch=watches.id"
                ~cb:(fun row -> rows := List.map Option.get (Array.to_list row) :: !rows)
            in
            Alcotest.(check string) "metadata query succeeds" "OK"
              (Sqlite3.Rc.to_string result);
            !rows
          in
          let before = metadata () in
          Alcotest.(check int) "one observed head, schedule and title" 1 (List.length before);
          let activity = { activity with now = 61.; fingerprint = "after" } in
          Alcotest.(check bool) "the generated head event counts toward the forge cap" true
            (observe store watch ~activity ~display_title:{ title with title = "After" }
               ~signals:(head "B") [ occurrence "would-fit-alone" ] = Error Limit);
          Alcotest.(check (list (list string))) "the stop preserves the previous observation"
            before (metadata ());
          check_limit_stopped store owner grant.grant_id;
          Alcotest.(check (list string)) "none of the overflowing events reached the inbox"
            [ stop_text ] (texts store owner)))

let limit_notice_lifecycle () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let grant = grant_pair store owner binding in
      let events = too_many ~extra:0 "exact" in
      let watch = ok (register store ~recipient:owner ~binding ~baseline:events) in
      ok (stop_at_limit store watch);
      let ask () = awaiting_id (ok (request store ~recipient:owner ~binding ~auto:true ~now:2.)) in
      let approve id = ignore (ok (decide store ~id ~allow:true ~now:3.)) in
      approve (ask ());
      let resumed = ok (register store ~recipient:owner ~binding ~baseline:events) in
      Alcotest.(check string) "synthetic history leaves room for the same full baseline"
        (id watch) (id resumed);
      Alcotest.(check (list string)) "the earlier stop is still unread" [ stop_text ] (texts store owner);
      ok (stop_at_limit store resumed);
      approve (ask ());
      ignore (ok (revoke_grant store ~id:grant.grant_id ~now:4.));
      Alcotest.(check bool) "manual stop cancels the limit exception" true
        (ok (limit_notices store ~recipient:owner) = []
         && ok (limit_subscriptions store) = []
         && ok (claim_notice_wake store resumed ~now:100.) = None);
      approve (ask ());
      ignore (ok (register store ~recipient:owner ~binding ~baseline:events));
      Alcotest.(check (list string)) "withdrawn stop notices stay gone" [] (texts store owner))

let limit_wake_yields_to_fresh_notice () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let watch = ok (watch_of store ~recipient:owner ~binding ~baseline:[]) in
      let singleton label watch now =
        match ok (claim_notice_wake store watch ~now) with
        | Some (id, [ notice ], _) when notice = id -> id
        | _ -> Alcotest.fail label
      in
      let accept watch key =
        ok (observe store watch [ occurrence key ]);
        let delivery = List.hd (ok (pending store watch)) in
        Alcotest.(check bool) "the watch accepts the comment" true
          (ok (claim store watch delivery) && ok (accept_notice store watch delivery));
        delivery.id
      in
      ok (decide_notices store watch ~allow:true);
      let earlier = accept watch "earlier-comment" in
      Alcotest.(check string) "the earlier comment already has a lease" earlier
        (singleton "expected the earlier comment's first wake" watch 99.);
      ok (stop_at_limit store watch);
      let stop = singleton "expected the stop notice's first wake" watch 100. in
      let request_id =
        awaiting_id (ok (request store ~recipient:owner ~binding ~auto:true ~now:110.))
      in
      ignore (ok (decide store ~id:request_id ~allow:true ~now:111.));
      let resumed = ok (register store ~recipient:owner ~binding ~baseline:[]) in
      ok (decide_notices store resumed ~allow:true);
      let fresh = accept resumed "new-comment" in
      let now = 101. +. wake_claim_lease_seconds in
      Alcotest.(check string) "the fresh comment wakes before either expired retry" fresh
        (singleton "expected a comment-only wake" resumed now);
      Alcotest.(check string) "the older expired ordinary wake gets the next turn" earlier
        (singleton "expected a separate ordinary retry" resumed now);
      Alcotest.(check string) "the stop retry keeps its original singleton ID" stop
        (singleton "expected a separate stop retry" resumed now))

let evict_after_limit_notice () =
  with_store (fun _ store ->
      let owner = recipient 1. in
      let grant = grant_pair store owner binding in
      let stopped = ok (register store ~recipient:owner ~binding ~baseline:[]) in
      ok (stop_at_limit store stopped);
      let ordinary n =
        let recipient = recipient (float_of_int (n + 2)) in
        let id = (grant_pair store recipient binding).grant_id in
        ignore (ok (register store ~recipient ~binding ~baseline:[]));
        ignore (ok (revoke_grant store ~id ~now:2.))
      in
      for i = 1 to 128 do ordinary i done;
      let notice = List.hd (ok (limit_notices store ~recipient:owner)) in
      Alcotest.(check bool) "capacity pressure preserves the stopped row while unread" true
        (List.exists (fun d -> d.grant_ref = grant.grant_id) (ok (displays store ~recipient:owner)));
      Alcotest.(check bool) "the agent acknowledges the stop notice" true
        (ok (acknowledge_notice store ~recipient:owner ~id:notice.id));
      ordinary 129;
      Alcotest.(check bool) "the acknowledged stopped row can be evicted" true
        (ok (displays store ~recipient:owner) = []))

let approval_is_bound_to_grant () =
  with_path (fun path ->
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () ->
          let recipient = recipient 1. in
          let first = "@home:https://example.org/team/project/pull/42" in
          let second = "@work:https://example.org/team/project/pull/42" in
          ignore (grant_pair store recipient first);
          ignore (grant_pair store recipient second);
          match ok (find store ~recipient ~binding:first), ok (find store ~recipient ~binding:second) with
          | `Approved first_approval, `Approved second_approval ->
              Alcotest.(check bool) "approval from another grant is rejected"
                true (register ~approval:first_approval store ~recipient ~binding:second ~baseline:[] =
                      Error Revoked);
              ignore (ok (register ~approval:second_approval store ~recipient ~binding:second ~baseline:[]))
          | _ -> Alcotest.fail "expected two grants without baselines"))

let restore_incarnation () =
  with_path (fun path ->
      let old_ = recipient 1. and new_ = recipient 2. in
      let other = recipient 3. in
      let stopped = "https://github.com/example/project/pull/43" in
      let waiting = "https://github.com/example/project/pull/44" in
      let refused = "https://github.com/example/project/pull/45" in
      let limit = "https://github.com/example/project/pull/46" in
      let baseline_only = "https://github.com/example/project/pull/47" in
      let store = ok (open_store path) in
      let grant = grant_pair store old_ binding in
      let activity = { now = 10.; closed = false; fingerprint = "initial" } in
      let watch = ok (register ~activity store ~recipient:old_ ~binding
                        ~baseline:[ occurrence "initial" ]) in
      let display_title = { grant = grant.grant_id; title = "PR title" } in
      let activity = { activity with now = 70.; fingerprint = "changed" } in
      ok (observe ~activity ~display_title store watch
            (List.map occurrence [ "initial"; "acked"; "unread"; "claimed" ]));
      let deliveries = ok (pending store watch) in
      let delivery key = List.find (fun d -> d.event.key = key) deliveries in
      let acked = delivery "acked" and unread = delivery "unread" in
      let in_flight = delivery "claimed" in
      List.iter (fun d ->
          Alcotest.(check bool) "claimed" true (ok (claim store watch d));
          Alcotest.(check bool) "accepted" true (ok (accept_notice store watch d)))
        [ acked; unread ];
      Alcotest.(check bool) "unfinished claim" true (ok (claim store watch in_flight));
      ok (decide_notices store watch ~allow:true);
      Alcotest.(check bool) "acknowledgement" true
        (ok (acknowledge_notice store ~recipient:old_ ~id:acked.id));
      ignore (ok (claim_notice_wake store watch ~now:100.));
      let stopped_grant = grant_pair store old_ stopped in
      let stopped_watch = ok (register store ~recipient:old_ ~binding:stopped ~baseline:[]) in
      ignore (ok (revoke_grant store ~id:stopped_grant.grant_id ~now:3.));
      let pending_id = awaiting_id (ok (request store ~recipient:old_ ~binding:waiting ~auto:false ~now:4.)) in
      let refused_id = awaiting_id (ok (request store ~recipient:old_ ~binding:refused ~auto:false ~now:5.)) in
      ignore (ok (decide store ~id:refused_id ~allow:false ~now:6.));
      let limited_watch = ok (watch_of store ~recipient:old_ ~binding:limit ~baseline:[]) in
      ok (stop_at_limit store limited_watch);
      let limit_ids = List.map (fun d -> d.id) (ok (limit_notices store ~recipient:old_)) in
      ignore (grant_pair store old_ baseline_only);
      let old_approval = match ok (find store ~recipient:old_ ~binding:baseline_only) with
        | `Approved approval -> approval
        | `Watching _ -> Alcotest.fail "expected baseline approval"
      in
      Alcotest.(check bool) "only the old identity requires a durable restore intent" true
        (ok (has_recipient store old_) && not (ok (has_recipient store new_)));
      close store;
      let store = ok (open_store path) in
      ok (transfer_incarnation store ~old_ ~new_);
      ok (transfer_incarnation store ~old_ ~new_);
      ok (transfer_incarnation store ~old_:new_ ~new_);
      close store;
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () ->
          Alcotest.(check bool) "the restored identity now carries the decisions" true
            (not (ok (has_recipient store old_)) && ok (has_recipient store new_));
          let current_grant = Option.get (ok (granted store ~recipient:new_ ~binding)) in
          Alcotest.(check string) "same authorization" grant.grant_id current_grant.grant_id;
          Alcotest.(check bool) "exactly one new activation" true
            (current_grant.activation = Int64.succ grant.activation);
          Alcotest.(check bool) "automatic decision preserved" true current_grant.automatic;
          Alcotest.(check bool) "previous incarnation lost authorization" true
            (ok (granted store ~recipient:old_ ~binding) = None);
          Alcotest.(check bool) "unrelated incarnation has no authorization" true
            (ok (granted store ~recipient:other ~binding) = None);
          Alcotest.(check bool) "old poll cannot commit" true (observe store watch [] = Error Revoked);
          Alcotest.(check bool) "old handle cannot revoke" true (revoke store watch = Error Revoked);
          Alcotest.(check bool) "old baseline cannot commit" true
            (register ~approval:old_approval store ~recipient:new_ ~binding:baseline_only ~baseline:[] = Error Revoked);
          let restored = match ok (find store ~recipient:new_ ~binding) with
            | `Watching restored -> restored
            | `Approved _ -> Alcotest.fail "restored watch requires a new baseline"
          in
          Alcotest.(check string) "stable watch id" (id watch) (id restored);
          let repeated = ok (register store ~recipient:new_ ~binding ~baseline:[ occurrence "ignored" ]) in
          Alcotest.(check bool) "repeated register is a no-op" true (restored = repeated);
          Alcotest.(check bool) "deadline preserved" true
            (not (ok (due store restored ~now:129.)) && ok (due store restored ~now:130.));
          Alcotest.(check bool) "title preserved" true
            (List.exists (fun d -> d.url = binding && d.cached = Some display_title)
               (ok (displays store ~recipient:new_)));
          let notice_ids recipient = List.map (fun d -> d.id) (ok (notices store ~recipient)) in
          Alcotest.(check bool) "old and unrelated inboxes empty" true
            (notice_ids old_ = [] && notice_ids other = []);
          Alcotest.(check (list string)) "unread notification retained" [ unread.id ]
            (List.map (fun d -> d.id) (ok (notices_with_binding store ~recipient:new_ ~bindings:[ binding ]) |> List.map snd));
          Alcotest.(check bool) "wake reservation retained" true
            (ok (claim_notice_wake store restored ~now:101.) = None);
          Alcotest.(check (list string)) "same unfinished claim" [ in_flight.id ]
            (List.map (fun d -> d.id) (ok (claimed store restored)));
          Alcotest.(check bool) "claim receipt survives restoration" true
            (ok (accept_notice store restored in_flight));
          Alcotest.(check bool) "receipt remains idempotent" true
            (ok (accept_notice store restored in_flight));
          ok (observe store restored (List.map occurrence [ "initial"; "acked"; "unread"; "claimed"; "new" ]));
          Alcotest.(check (list string)) "only the new event is pending" [ "new" ]
            (List.map (fun d -> d.event.key) (ok (pending store restored)));
          Alcotest.(check bool) "pending request retained" true
            (match ok (awaiting store ~id:pending_id) with
             | Some g -> Mesh_mail_ids.Identity.equal g.incarnation new_
             | None -> false);
          Alcotest.(check bool) "refusal stays effective under auto-approve" true
            (is_refused (ok (request store ~recipient:new_ ~binding:refused ~auto:true ~now:100.)));
          Alcotest.(check (list string)) "limit notice retained" limit_ids
            (List.map (fun d -> d.id) (ok (limit_notices store ~recipient:new_)));
          Alcotest.(check bool) "stopped watch stays stopped" true
            (find store ~recipient:new_ ~binding:stopped = Error Revoked);
          ignore (ok (resume_grant store ~id:stopped_grant.grant_id ~now:101.));
          let resumed = ok (register store ~recipient:new_ ~binding:stopped ~baseline:[]) in
          Alcotest.(check string) "stopped watch retains id on resume" (id stopped_watch) (id resumed)))

let transfer_conflicts () =
  with_store (fun _ store ->
      let old_ = recipient 1. and new_ = recipient 2. in
      let grant = grant_pair store old_ binding in
      let watch = ok (register store ~recipient:old_ ~binding ~baseline:[]) in
      let foreign = Mesh_mail_ids.Identity.make ~name:new_.name ~created:new_.created ~agent:"claude" |> Option.get in
      Alcotest.(check bool) "different agent forbidden" true
        (transfer_incarnation store ~old_ ~new_:foreign = Error Invalid);
      let collision = awaiting_id (ok (request store ~recipient:new_ ~binding ~auto:false ~now:2.)) in
      ignore (ok (decide store ~id:collision ~allow:false ~now:3.));
      let unchanged () =
        Alcotest.(check bool) "original grant unchanged" true
          (ok (granted store ~recipient:old_ ~binding) = Some grant);
        Alcotest.(check bool) "original watch unchanged" true
          (ok (find store ~recipient:old_ ~binding) = `Watching watch)
      in
      Alcotest.(check bool) "conflicting refusal cannot be overwritten" true
        (transfer_incarnation store ~old_ ~new_ = Error Invalid);
      unchanged ();
      Alcotest.(check bool) "destination refusal still applies" true
        (is_refused (ok (request store ~recipient:new_ ~binding ~auto:true ~now:4.)));
      for i = 1 to 32 do
        ignore (grant_pair store new_ (Printf.sprintf "repo/pr:%d" i))
      done;
      Alcotest.(check bool) "per-recipient grant cap survives transfer" true
        (transfer_incarnation store ~old_ ~new_ = Error Limit);
      unchanged ())

let transfer_pending_caps () =
  with_store (fun _ store ->
      let old_ = recipient 1. and new_ = recipient 2. in
      let ask recipient binding =
        awaiting_id (ok (request store ~recipient ~binding ~auto:false ~now:1.))
      in
      let old_id = ask old_ binding in
      let ids = List.init 8 (fun i -> ask new_ (Printf.sprintf "repo/pr:%d" i)) in
      Alcotest.(check bool) "per-recipient pending cap survives transfer" true
        (transfer_incarnation store ~old_ ~new_ = Error Limit);
      let pending_recipient id = (Option.get (ok (awaiting store ~id))).incarnation in
      Alcotest.(check bool) "old pending request unchanged" true
        (Mesh_mail_ids.Identity.equal old_ (pending_recipient old_id));
      ignore (ok (decide store ~id:(List.hd ids) ~allow:false ~now:2.));
      ok (transfer_incarnation store ~old_ ~new_);
      Alcotest.(check int) "both sets of requests fit together" 8 (List.length (ok (requests store)));
      Alcotest.(check bool) "old request moved" true
        (Mesh_mail_ids.Identity.equal new_ (pending_recipient old_id));
      List.iter (fun id ->
          Alcotest.(check bool) "destination request retained" true
            (Mesh_mail_ids.Identity.equal new_ (pending_recipient id))) (List.tl ids))

let migrate_restore_version () =
  with_path (fun path ->
      let owner = recipient 1. in
      let store = ok (open_store path) in
      ignore (grant_pair store owner binding);
      let watch = ok (register store ~recipient:owner ~binding ~baseline:[]) in
      close store;
      (* Main already migrated restored-watch ids to version 9. That index
         stays in place while the account pin is added at version 10. *)
      let db = Sqlite3.db_open path in
      Alcotest.(check string) "fixture has the version 9 restore schema" "OK"
        (Sqlite3.exec db "DROP INDEX grants_default_url; ALTER TABLE grants DROP COLUMN default_url; PRAGMA user_version=9"
         |> Sqlite3.Rc.to_string);
      ignore (Sqlite3.db_close db);
      let store = ok (open_store path) in
      Fun.protect ~finally:(fun () -> close store) (fun () ->
          Alcotest.(check (option string)) "implicit binding pinned from version 9"
            (Some binding) (ok (default_binding store ~recipient:owner ~url:binding));
          match ok (find store ~recipient:owner ~binding) with
          | `Watching restored -> Alcotest.(check string) "watch id preserved" (id watch) (id restored)
          | `Approved _ -> Alcotest.fail "existing watch lost its baseline"))

let transfer_default_pin () =
  with_store (fun _ store ->
      let old_ = recipient 1. and new_ = recipient 2. in
      let first = "@work:" ^ binding and second = "@personal:" ^ binding in
      let ask recipient selected =
        awaiting_id (ok (request_default store ~recipient ~url:binding ~binding:selected
                          ~auto:false ~auto_pending:false ~now:1.)) in
      let old_id = ask old_ first in
      let new_id = ask new_ second in
      Alcotest.(check bool) "different pinned accounts for one URL cannot be merged" true
        (transfer_incarnation store ~old_ ~new_ = Error Invalid);
      let pinned recipient expected =
        Alcotest.(check (option string)) "binding pinned to its incarnation"
          expected (ok (default_binding store ~recipient ~url:binding)) in
      pinned old_ (Some first); pinned new_ (Some second);
      ignore (ok (decide store ~id:new_id ~allow:false ~now:2.));
      (* Consume the refusal, which removes that destination grant. *)
      Alcotest.(check bool) "destination refusal stays effective" true
        (is_refused (ok (request_default store ~recipient:new_ ~url:binding ~binding:second
                        ~auto:true ~auto_pending:true ~now:3.)));
      ok (transfer_incarnation store ~old_ ~new_);
      pinned old_ None; pinned new_ (Some first);
      let retry = ask new_ first in
      Alcotest.(check string) "pending request identity survives transfer and retry" old_id retry)

let () =
  Alcotest.run "Forge watch store"
    [
      ( "durable events",
        [
          Alcotest.test_case "baseline, crash, dedup and revocation" `Quick
            lifecycle;
          Alcotest.test_case "standalone issue and pipeline deduplication" `Quick standalone_observations;
          Alcotest.test_case "signal baselines across migration, restart and resume" `Quick
            signal_history;
          Alcotest.test_case "adaptive polling across restart and resume" `Quick polling_schedule;
          Alcotest.test_case "legacy and atomic display metadata" `Quick display_metadata;
          Alcotest.test_case "poll and reconcile through callbacks" `Quick
            dispatcher;
          Alcotest.test_case "atomic notice receipt and incarnation" `Quick
            notice;
          Alcotest.test_case "recover crash between claim and acceptance" `Quick
            recover_claim;
          Alcotest.test_case "wake reservation lease recovers after crash" `Quick
            recover_wake_lease;
          Alcotest.test_case "expired wake batches retain their original members" `Quick
            recover_separate_wake_batches;
          Alcotest.test_case "migrate a legacy permanent wake claim" `Quick
            migrate_v1_wake_claim;
        ] );
      ( "owner decisions",
        [
          Alcotest.test_case "request, approve, watch and revoke" `Quick grant_lifecycle;
          Alcotest.test_case "a refusal is reported once" `Quick refusal_reported_once;
          Alcotest.test_case "auto-approve" `Quick auto_approve;
          Alcotest.test_case "pending caps without eviction" `Quick pending_caps;
          Alcotest.test_case "granted rows are capped" `Quick grant_caps;
          Alcotest.test_case "revoked watches make room" `Quick revoked_watches_evicted;
          Alcotest.test_case "a resumed watch is not evicted" `Quick resumed_watch_kept;
          Alcotest.test_case "a failed baseline is listed, not watching yet" `Quick
            failed_baseline_listed;
          Alcotest.test_case "stop and resume" `Quick stop_and_resume;
          Alcotest.test_case "an earlier activation commits nothing" `Quick stale_activation;
          Alcotest.test_case "an approval belongs to one grant" `Quick approval_is_bound_to_grant;
          Alcotest.test_case "request after a stop waits for the owner" `Quick
            request_after_stop;
          Alcotest.test_case "request after a stop is capped" `Quick
            request_after_stop_capped;
          Alcotest.test_case "one row per pair across handles" `Quick one_row_per_pair;
          Alcotest.test_case "purge of absent incarnations" `Quick purge_absent_incarnations;
          Alcotest.test_case "version 9 restore migration preserves watch ids" `Quick migrate_restore_version;
          Alcotest.test_case "restore keeps default account pins and rejects conflicting pins" `Quick transfer_default_pin;
          Alcotest.test_case "restore transfers all watch states and receipts" `Quick restore_incarnation;
          Alcotest.test_case "restore conflicts and limits roll back" `Quick transfer_conflicts;
          Alcotest.test_case "restore pending caps and disjoint destination" `Quick transfer_pending_caps;
          Alcotest.test_case "populated version 2 store migrates" `Quick migrate_v2_store;
        ] );
      ( "event history limit",
        [
          Alcotest.test_case "a first baseline past the cap stops the watch" `Quick
            limit_first_register;
          Alcotest.test_case "a resumed baseline past the cap stops it again" `Quick
            limit_resume;
          Alcotest.test_case "a poll past the cap delivers, then stops" `Quick limit_poll;
          Alcotest.test_case "overflow rolls back signal snapshot, events and schedule" `Quick
            limit_rollback_preserves_signal_observation;
          Alcotest.test_case "manual stop and forge cap exclude terminal notices" `Quick
            limit_notice_lifecycle;
          Alcotest.test_case "fresh notices wake before expired terminal retries" `Quick
            limit_wake_yields_to_fresh_notice;
          Alcotest.test_case "an unread terminal notice protects its stopped watch" `Quick
            evict_after_limit_notice;
        ] );
    ]
