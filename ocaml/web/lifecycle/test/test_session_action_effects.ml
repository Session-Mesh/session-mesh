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

(* _carry_helper_snapshot: the real path, its identity and digest; a refusal for anything but a bounded regular file *)
let helper () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let file = Filename.concat dir "mesh-platform" in
  Out_channel.with_open_bin file (fun oc -> output_string oc "#!/bin/sh\n");
  let link = Filename.concat dir "link" in
  Unix.symlink file link;
  let snap ?max_bytes p = Session_switch_effects.helper_snapshot ?max_bytes p in
  (match (snap (Some file), snap (Some link)) with
  | Ok (`List [ `String p; _; `String digest ] as a), Ok b ->
      Alcotest.(check string) "the real path" (Unix.realpath file) p;
      Alcotest.(check string) "its digest" Digestif.SHA256.(to_hex (digest_string "#!/bin/sh\n")) digest;
      Alcotest.(check bool) "a link pins its target" true (Yojson.Safe.equal a b)
  | _ -> Alcotest.fail "no snapshot");
  let refused name r =
    match r with
    | Error { G7b_switch.code = Some "helper-unavailable"; _ } -> ()
    | Error _ | Ok _ -> Alcotest.failf "%s: not refused" name
  in
  refused "not found" (snap None);
  refused "missing" (snap (Some (Filename.concat dir "nobody")));
  refused "a folder" (snap (Some dir));
  refused "too large" (snap ~max_bytes:4 (Some file))

(* _legacy_switch_begin / _legacy_switch_end on a private configuration folder *)
let legacy () =
  let conf = scratch () in
  Fun.protect ~finally:(fun () -> remove conf) @@ fun () ->
  let marker = Filename.concat conf ".backend-profiles.legacy-switch" in
  let begin_ () =
    Session_switch_effects.legacy_switch_begin ~conf ~request_id:(`String "r1") ~name:(`String "cx1") ~created:(`Float 5.5)
  in
  let busy name = function
    | Error (G7b_error.Http { status = Conflict; text = Some "Account migration or switch is busy; nothing was stopped"; _ }) -> ()
    | Error e -> Alcotest.failf "%s: %s" name (G7b_error.message e)
    | Ok _ -> Alcotest.failf "%s: began" name
  in
  let lease = match begin_ () with Ok l -> l | Error e -> Alcotest.fail (G7b_error.message e) in
  Alcotest.(check string) "the marker" {|{"version":1,"request_id":"r1","name":"cx1","created":5.5}|}
    (In_channel.with_open_bin marker In_channel.input_all);
  Alcotest.(check int) "private" 0o600 ((Unix.stat marker).st_perm land 0o777);
  busy "a second switch" (begin_ ());
  Alcotest.(check bool) "the phase holds" true
    (G7b_launch.check_active (Some (Session_switch_effects.legacy_phase lease)) = Ok ());
  Alcotest.(check bool) "ended" true (Session_switch_effects.legacy_switch_end lease ~completed:true = Ok ());
  Alcotest.(check bool) "the marker removed" false (Sys.file_exists marker);
  (* an uncompleted switch keeps its marker, which then blocks the next one *)
  let lease = match begin_ () with Ok l -> l | Error e -> Alcotest.fail (G7b_error.message e) in
  Alcotest.(check bool) "ended, not completed" true (Session_switch_effects.legacy_switch_end lease ~completed:false = Ok ());
  Alcotest.(check bool) "the marker kept" true (Sys.file_exists marker);
  busy "a marker left" (begin_ ());
  Unix.unlink marker;
  (* a marker replaced meanwhile is not removed *)
  let lease = match begin_ () with Ok l -> l | Error e -> Alcotest.fail (G7b_error.message e) in
  Unix.unlink marker;
  Out_channel.with_open_gen [ Open_wronly; Open_creat ] 0o600 marker (fun oc -> output_string oc "other");
  (match Session_switch_effects.legacy_switch_end lease ~completed:true with
  | Error (G7b_error.Os_error _) -> ()
  | _ -> Alcotest.fail "a foreign marker removed");
  Alcotest.(check string) "the foreign marker kept" "other" (In_channel.with_open_bin marker In_channel.input_all);
  Unix.unlink marker;
  (* a migration under way *)
  Out_channel.with_open_gen [ Open_wronly; Open_creat ] 0o600 (Filename.concat conf "backend-profiles.json") ignore;
  busy "native profiles" (begin_ ());
  Unix.unlink (Filename.concat conf "backend-profiles.json");
  (* a lock file that is a link *)
  Unix.unlink (Filename.concat conf ".backend-profiles.lock");
  Unix.symlink "/dev/null" (Filename.concat conf ".backend-profiles.lock");
  busy "a linked lock" (begin_ ());
  (* a dangling link: never followed into a creation *)
  Unix.unlink (Filename.concat conf ".backend-profiles.lock");
  let target = Filename.concat conf "elsewhere" in
  Unix.symlink target (Filename.concat conf ".backend-profiles.lock");
  busy "a dangling linked lock" (begin_ ());
  Alcotest.(check bool) "nothing created through the link" false (Sys.file_exists target)

let darwin_context () =
  let context kind env = match Launch_effects.default_switch_context ~environ:env ~agent:kind ~expected_revision:None with
    | Ok c -> c | Error e -> Alcotest.fail (G7b_error.message e) in
  let check ?(configuration_only = false) kind env values expected keys =
    let calls = ref [] in
    let confirm ~key ~expected ~unset =
      calls := !calls @ [key];
      Ok (List.assoc_opt key values = Some expected &&
          List.for_all (fun k -> match List.assoc_opt k values with None | Some "" -> true | Some _ -> false) unset)
    in
    let result = Session_action_effects.confirm_darwin_context ~configuration_only ~confirm ~kind ~context:(context kind env) ~environ:env in
    Alcotest.(check bool) "confirmed only the selected layout" expected (result = Ok ());
    Alcotest.(check (list string)) "keys confirmed" keys !calls
  in
  let home = ["HOME", "/fixture-home"] in
  check "claude" home home true ["HOME"];
  check "claude" home (home @ ["CLAUDE_CONFIG_DIR", "/fixture-home/.claude"]) false ["HOME"];
  check "claude" home (home @ ["ANTHROPIC_API_KEY", "override"]) false ["HOME"];
  check ~configuration_only:true "claude" home (home @ ["ANTHROPIC_API_KEY", "override"]) true ["HOME"];
  check ~configuration_only:true "codex" home (home @ ["OPENAI_API_KEY", "override"]) true ["CODEX_HOME"; "HOME"];
  let explicit = home @ ["CLAUDE_CONFIG_DIR", "/fixture-home/.claude"] in
  check "claude" explicit explicit true ["CLAUDE_CONFIG_DIR"];
  check "claude" explicit home false ["CLAUDE_CONFIG_DIR"];
  check "codex" home home true ["CODEX_HOME"; "HOME"];
  check "codex" home (home @ ["CODEX_HOME", "/fixture-home/.codex"]) true ["CODEX_HOME"];
  check "codex" (home @ ["CODEX_HOME", "/custom"]) home false ["CODEX_HOME"]

let default_symlink () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let first = Filename.concat dir "first" and second = Filename.concat dir "second" and link = Filename.concat dir "link" in
  Unix.mkdir first 0o700; Unix.mkdir second 0o700; Unix.symlink first link;
  let context id root = `Assoc [ ("id", `String id); ("backend", `String "codex");
                                 ("roots", `Assoc [("config", `String root)]) ] in
  let identity id root = Session_relaunch.switch_root_identity (context id root) in
  let before = identity "default" link in
  Alcotest.(check bool) "default follows the same directory" true (before = identity "default" first);
  Alcotest.(check bool) "named profile still refuses a link" true (Result.is_error (identity "work" link));
  List.iter (fun (backend, roles) ->
    let context id root roles = `Assoc [ ("id", `String id); ("backend", `String backend);
      ("roots", `Assoc (List.map (fun role -> role, `String root) roles)) ] in
    let actual id root roles = Session_relaunch.switch_root_identity (context id root roles) in
    let stat = Unix.stat first in
    let expected = Ok (`List (List.map (fun _ -> `List [ `Int stat.st_dev; `Int stat.st_ino ]) roles)) in
    Alcotest.(check bool) "all protocol roots are pinned" true (actual "work" first roles = expected);
    Alcotest.(check bool) "a missing protocol root refuses" true
      (Result.is_error (actual "work" first (List.tl roles)));
    Alcotest.(check bool) "every named protocol root refuses symlinks" true
      (Result.is_error (actual "work" link roles));
    Alcotest.(check bool) "default protocol roots follow directory links" true
      (actual "default" link roles = expected))
    [ "pi", [ "config"; "history" ]; "opencode-v2", [ "config"; "data"; "state"; "cache" ] ];
  Unix.unlink link; Unix.symlink second link;
  Alcotest.(check bool) "retargeting changes the bound identity" true (before <> identity "default" link)

let process_discovery () =
  let module Fs = Mesh_agent_discover_fs in
  let pid = Unix.getpid () in
  Alcotest.(check bool) "own command line is available" true (Fs.proc_cmdline pid <> []);
  (match Fs.proc_cwd pid with
   | Some cwd -> Alcotest.(check string) "own directory" (Unix.realpath (Sys.getcwd ())) (Unix.realpath cwd)
   | None -> Alcotest.fail "own directory unavailable");
  let started = Fs.start_value (Fs.proc_start pid) in
  Alcotest.(check bool) "start is epoch seconds" true (started > Unix.gettimeofday () -. 60. && started <= Unix.gettimeofday ())

let () =
  Alcotest.run "session_action_effects"
    [ ("pieces", [ Alcotest.test_case "the Pi overlay" `Quick overlay; Alcotest.test_case "bound relaunch" `Quick bound;
          Alcotest.test_case "an unreadable /proc" `Quick unreadable_proc;
          Alcotest.test_case "Darwin confirms the selected layout" `Quick darwin_context;
          Alcotest.test_case "default directory symlinks" `Quick default_symlink;
          Alcotest.test_case "portable process discovery" `Quick process_discovery;
          Alcotest.test_case "the carry helper's snapshot" `Quick helper;
          Alcotest.test_case "the legacy switch's marker" `Quick legacy ]) ]
