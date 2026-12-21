(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let temporary_dir () =
  let path = Filename.temp_file "mesh-forge-expiry-" "" in
  Sys.remove path;
  Unix.mkdir path 0o700;
  path

let warning state ~now account expiry =
  match Forge_watch_expiry.warnings state ~now ~account ~expiry_date:expiry with
  | [ item ] -> Some item
  | [] -> None
  | _ -> Alcotest.fail "scheduler returned more than one outstanding warning"

let schedule_and_restart () =
  Eio_main.run @@ fun _ ->
  let dir = temporary_dir () in
  Fun.protect ~finally:(fun () ->
      List.iter (fun file -> try Unix.unlink (Filename.concat dir file) with _ -> ())
        [ "reminders.json" ]; Unix.rmdir dir) (fun () ->
      let path = Filename.concat dir "reminders.json" in
      let account = { Forge_watch_expiry.host = "gitlab.com"; alias = Some "work" } in
      let state = Forge_watch_expiry.make ~path in
      let first = warning state ~now:0. account "2027-01-20" in
      Alcotest.(check bool) "future expiry is not due yet" true (first = None);
      let seven_day_warning =
        match Forge_watch_expiry.warnings state ~now:1_799_798_400. ~account ~expiry_date:"2027-01-20" with
        | [ item ] -> item
        | _ -> Alcotest.fail "expected one warning for an elapsed threshold"
      in
      Alcotest.(check string) "oldest outstanding threshold is selected first" "7d"
        (Forge_watch_expiry.threshold_name seven_day_warning.threshold);
      let recipient = String.make 64 'a' in
      Alcotest.(check bool) "record first recipient before completing a reminder" true
        (Result.is_ok (Forge_watch_expiry.mark_recipient state ~account
          ~expiry_date:"2027-01-20" seven_day_warning.threshold recipient));
      let state = Forge_watch_expiry.make ~path in
      Alcotest.(check (option (list string))) "partial receipt survives restart" (Some [recipient])
        (Forge_watch_expiry.recipients state ~account ~expiry_date:"2027-01-20" seven_day_warning.threshold);
      Alcotest.(check bool) "sent warning is durably recorded" true
        (Result.is_ok (Forge_watch_expiry.mark_sent state ~account ~expiry_date:"2027-01-20" seven_day_warning.threshold));
      let state = Forge_watch_expiry.make ~path in
      Alcotest.(check bool) "delivered warning stays visible" true
        (Option.is_some (Forge_watch_expiry.due ~now:1_799_798_400. ~expiry_date:"2027-01-20"));
      let next =
        match Forge_watch_expiry.warnings state ~now:1_800_401_400. ~account ~expiry_date:"2027-01-20" with
        | [ item ] -> item
        | _ -> Alcotest.fail "expected the most urgent remaining reminder after restart"
      in
      Alcotest.(check string) "only the 1h reminder is sent after missed thresholds" "1h"
        (Forge_watch_expiry.threshold_name next.threshold);
      Alcotest.(check bool) "most urgent warning is recorded" true
        (Result.is_ok (Forge_watch_expiry.mark_sent state ~account ~expiry_date:"2027-01-20" next.threshold));
      let state = Forge_watch_expiry.make ~path in
      Alcotest.(check bool) "earlier missed thresholds are never replayed" true
        (warning state ~now:1_800_401_400. account "2027-01-20" = None);
      Alcotest.(check bool) "no reminder after expiration" true
        (warning state ~now:1_800_410_000. account "2027-01-20" = None);
      Alcotest.(check bool) "changed expiry starts a fresh cycle" true
        (Option.is_some (warning state ~now:1_800_401_400. account "2027-01-21"));
      Alcotest.(check bool) "invalid calendar dates are ignored" true
        (warning state ~now:1_800_405_000. account "2027-02-29" = None))

let account_settings () =
  Eio_main.run @@ fun _ ->
  let dir = temporary_dir () in
  Fun.protect ~finally:(fun () ->
      List.iter (fun file -> try Unix.unlink (Filename.concat dir file) with _ -> ())
        [ "settings.json" ]; Unix.rmdir dir) (fun () ->
      let state = Forge_watch_settings.make ~path:(Filename.concat dir "settings.json") in
      let named = { Forge_watch_settings.host = "github.com"; alias = Some "work" } in
      let implicit = { Forge_watch_settings.host = "github.com"; alias = None } in
      Alcotest.(check bool) "set host default" true
        (Result.is_ok (Forge_watch_settings.set_default state ~host:"github.com" ~account:(Some named)));
      Alcotest.(check bool) "set explicit project override" true
        (Result.is_ok (Forge_watch_settings.set_project state ~project_id:"P-42" ~host:"github.com"
                         (Forge_watch_settings.Explicit implicit)));
      Alcotest.(check bool) "change host default" true
        (Result.is_ok (Forge_watch_settings.set_default state ~host:"github.com" ~account:None));
      Alcotest.(check bool) "explicit override survives default change" true
        (Forge_watch_settings.project state ~project_id:"P-42" ~host:"github.com"
         = Some (Forge_watch_settings.Explicit implicit));
      Alcotest.(check bool) "project host mismatch is rejected" true
        (Result.is_error (Forge_watch_settings.set_project state ~project_id:"P-42" ~host:"github.com"
                           (Forge_watch_settings.Explicit { named with host = "gitlab.com" })));
      Alcotest.(check bool) "policy persists by host scoped alias" true
        (Result.is_ok (Forge_watch_settings.set_policy state ~account:named ~automatic:true));
      let restarted = Forge_watch_settings.make ~path:(Filename.concat dir "settings.json") in
      Alcotest.(check bool) "policy survives restart" true
        (Forge_watch_settings.policy restarted ~account:named = Some (Some true));
      Alcotest.(check bool) "clearing project selection returns inheritance" true
        (Result.is_ok (Forge_watch_settings.set_project restarted ~project_id:"P-42" ~host:"github.com"
                         Forge_watch_settings.Inherit));
      Alcotest.(check bool) "inherit is restored" true
        (Forge_watch_settings.project restarted ~project_id:"P-42" ~host:"github.com"
         = Some Forge_watch_settings.Inherit))

let () =
  Alcotest.run "Forge state"
    [ ("durability", [
          Alcotest.test_case "threshold and restart" `Quick schedule_and_restart;
          Alcotest.test_case "host defaults and project inheritance" `Quick account_settings ]) ]
