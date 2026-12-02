(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The pieces of Session_action_effects the differential (tests/web-front-session-request.test.ts) does not reach:
   pimcp.profile_overlay_matches (a Pi switch), _relaunches_bound_in_place and the default account's observation
   when /proc cannot be read. *)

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

(* the observed foreground agent's default context: a /proc that cannot be read is the 409 of an unbound context *)
let unreadable_proc () =
  let proc = scratch () in
  Fun.protect ~finally:(fun () -> remove proc) @@ fun () ->
  let refused = "Default account context is unavailable; nothing was stopped" in
  let observed pid = `Assoc [ ("type", `String "codex"); ("foreground", `Bool true); ("pid", `Int pid) ] in
  let check name ?(kind = "codex") ~proc_root agent =
    match Session_action_effects.observe_default ~proc_root ~kind agent with
    | Error (G7b_error.Http { status = Conflict; text = Some text; _ }) -> Alcotest.(check string) name refused text
    | Error e -> Alcotest.failf "%s: %s" name (G7b_error.message e)
    | Ok _ -> Alcotest.failf "%s: an observation" name
  in
  Alcotest.(check bool) "no agent observed: nothing to bind" true
    (Session_action_effects.observe_default ~proc_root:proc ~kind:"codex" None = Ok None);
  check "an empty /proc" ~proc_root:proc (Some (observed (Unix.getpid ())));
  let entry = Filename.concat proc (string_of_int (Unix.getpid ())) in
  Unix.mkdir entry 0o000;
  check "a process folder that cannot be read" ~proc_root:proc (Some (observed (Unix.getpid ())));
  Unix.chmod entry 0o700;
  check "a process gone" ~proc_root:"/proc" (Some (observed 0x3fffffff));
  check "another agent" ~kind:"claude" ~proc_root:"/proc" (Some (observed (Unix.getpid ())));
  check "a background agent" ~proc_root:"/proc"
    (Some (`Assoc [ ("type", `String "codex"); ("foreground", `Bool false); ("pid", `Int (Unix.getpid ())) ]))

let () =
  Alcotest.run "session_action_effects"
    [ ("pieces", [ Alcotest.test_case "the Pi overlay" `Quick overlay; Alcotest.test_case "bound relaunch" `Quick bound;
          Alcotest.test_case "an unreadable /proc" `Quick unreadable_proc ]) ]
