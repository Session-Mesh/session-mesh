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
              read = (fun ~recipient:_ ~binding:_ -> !read);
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
            Ok [ occurrence "new-after-revoke" ]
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
            (ok (claim_notice_wake store watch) = None);
          ok (decide_notices store watch ~allow:true);
          Alcotest.(check (list string))
            "exactly one notice" [ d.id ] (list owner);
          Alcotest.(check bool)
            "approved notice can only be reserved once" true
            (ok (claim_notice_wake store watch) = Some (d.id, [ d.id ])
            && ok (claim_notice_wake store watch) = None);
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
          Alcotest.test_case "poll and reconcile through callbacks" `Quick
            dispatcher;
          Alcotest.test_case "atomic notice receipt and incarnation" `Quick
            notice;
          Alcotest.test_case "recover crash between claim and acceptance" `Quick
            recover_claim;
        ] );
    ]
