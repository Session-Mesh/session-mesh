(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The pieces of Session_action_effects the differential (tests/web-front-session-request.test.ts) does not reach:
   pimcp.profile_overlay_matches (a Pi switch) and _relaunches_bound_in_place. *)

let scratch () =
  let dir = Filename.temp_dir "action-effects-" "" in
  Unix.chmod dir 0o700;
  dir

let rec remove path =
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Array.iter (fun n -> remove (Filename.concat path n)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error _ -> ()

let overlay () =
  let conf = scratch () in
  Fun.protect ~finally:(fun () -> remove conf) @@ fun () ->
  let root = Filename.concat conf "pi-agent-overlays" in
  let overlay = Filename.concat root "work" in
  let profile = "/profiles/work" in
  let check name expected = Alcotest.(check bool) name expected (Session_action_effects.overlay_matches ~overlay ~conf_dir:conf ~profile) in
  check "no overlay folder" false;
  Unix.mkdir root 0o700;
  Unix.mkdir overlay 0o700;
  check "no sessions link" false;
  Unix.symlink (Filename.concat profile "sessions") (Filename.concat overlay "sessions");
  check "the profile's overlay" true;
  Alcotest.(check bool) "another profile" false
    (Session_action_effects.overlay_matches ~overlay ~conf_dir:conf ~profile:"/profiles/other");
  Alcotest.(check bool) "a relative overlay" false
    (Session_action_effects.overlay_matches ~overlay:"pi-agent-overlays/work" ~conf_dir:conf ~profile);
  Unix.chmod overlay 0o755;
  check "an overlay others may read" false;
  Unix.chmod overlay 0o700;
  Unix.chmod root 0o750;
  check "a root others may read" false;
  Unix.chmod root 0o700;
  let elsewhere = Filename.concat conf "elsewhere" in
  Unix.mkdir elsewhere 0o700;
  Alcotest.(check bool) "outside the overlays" false
    (Session_action_effects.overlay_matches ~overlay:elsewhere ~conf_dir:conf ~profile)

let bound () =
  let raw caps = `Assoc [ ("pty_capabilities", caps) ] in
  let check name expected j = Alcotest.(check bool) name expected (Session_action_effects.relaunches_bound_in_place j) in
  check "both" true (raw (`List [ `String "agent_relaunch_v1"; `String "agent_relaunch_bound_v1" ]));
  check "one" false (raw (`List [ `String "agent_relaunch_v1" ]));
  check "not a list" false (raw (`String "agent_relaunch_v1 agent_relaunch_bound_v1"));
  check "no field" false (`Assoc []);
  check "not a row" false `Null

let () =
  Alcotest.run "session_action_effects"
    [ ("pieces", [ Alcotest.test_case "the Pi overlay" `Quick overlay; Alcotest.test_case "bound relaunch" `Quick bound ]) ]
