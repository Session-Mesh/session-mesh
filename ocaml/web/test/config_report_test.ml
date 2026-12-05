(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* release_identity() of GET /api/config: the release folder and its
   bundle.json. The expected values are server.release_identity()'s for the
   same layouts (ROOT replaced, Python 3.12); the end-to-end comparison in
   tests/web-front-config-differential.test.ts sees a source checkout only. *)

let layouts =
  [
    (* folder holding app/, bundle.json (None: absent), app/.git, expected *)
    ( "V1.2.3",
      Some {|{"source_revision": "abcdef12"}|},
      false,
      {|{"release":null,"revision":"abcdef12"}|} );
    ("c1", None, true, {|{"release":"development","revision":null}|});
    ("c2", None, false, {|{"release":null,"revision":null}|});
    ("c6", Some "[1]", true, {|{"release":"development","revision":null}|});
    ("c7", Some "{oops", false, {|{"release":null,"revision":null}|});
    ( "release-x",
      Some {|{"source_revision": "abc1234"}|},
      false,
      {|{"release":null,"revision":"abc1234"}|} );
    ("v0.2", Some "{}", false, {|{"release":null,"revision":null}|});
    ( "v0.2.0",
      Some {|{"source_revision": "0123456789abcdef0123456789abcdef01234567"}|},
      false,
      {|{"release":"v0.2.0","revision":"0123456789ab"}|} );
    ( "v0.2.0-nightly.20261129.2",
      Some {|{"source_revision": "ABCDEF1234"}|},
      false,
      {|{"release":"v0.2.0-nightly.20261129.2","revision":null}|} );
    ("v1.2.3", Some "{}", false, {|{"release":"v1.2.3","revision":null}|});
    ( "v1.2.3-",
      Some {|{"source_revision": 5}|},
      false,
      {|{"release":null,"revision":null}|} );
    ( "v1.2.3-rc.1",
      Some {|{"source_revision": "zz", "source_revision": "abcdef1"}|},
      false,
      {|{"release":"v1.2.3-rc.1","revision":"abcdef1"}|} );
  ]

let write path text =
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

let release () =
  let root = Filename.temp_dir "config-report-" "" in
  Fun.protect ~finally:(fun () ->
      ignore (Sys.command ("rm -rf " ^ Filename.quote root)))
  @@ fun () ->
  let count = ref 0 in
  List.iter
    (fun (name, bundle, git, expected) ->
      (* the folder name is the release name: "V1.2.3" and "v1.2.3" must not meet on a case-insensitive file
         system, so each layout has a parent folder of its own *)
      incr count;
      let holder = Filename.concat root (string_of_int !count) in
      Unix.mkdir holder 0o700;
      let dir = Filename.concat holder name in
      let app = Filename.concat dir "app" in
      Unix.mkdir dir 0o700;
      Unix.mkdir app 0o700;
      Option.iter (write (Filename.concat dir "bundle.json")) bundle;
      if git then write (Filename.concat app ".git") "";
      Alcotest.(check string)
        name expected
        (Yojson.Safe.to_string
           (Config_report.release_identity ~install_dir:app)))
    layouts;
  (* a bundle.json that is a folder: unreadable, as an OSError *)
  let dir = Filename.concat root "c13" in
  Unix.mkdir dir 0o700;
  Unix.mkdir (Filename.concat dir "app") 0o700;
  Unix.mkdir (Filename.concat dir "bundle.json") 0o700;
  Alcotest.(check string)
    "c13" {|{"release":null,"revision":null}|}
    (Yojson.Safe.to_string
       (Config_report.release_identity ~install_dir:(Filename.concat dir "app")))

let claude_layout () =
  let home = Filename.temp_dir "claude-layout-" "" in
  Fun.protect ~finally:(fun () -> ignore (Sys.command ("rm -rf " ^ Filename.quote home)))
  @@ fun () ->
  let folder = Filename.concat home ".claude" in
  let legacy = Filename.concat home ".claude.json" in
  let target = Filename.concat folder ".claude.json" in
  let check name configured expected =
    let getenv = function "HOME" -> Some home | "CLAUDE_CONFIG_DIR" -> configured | _ -> None in
    Alcotest.(check string) name expected
      (Yojson.Safe.to_string (Config_report.claude_config_layout ~getenv))
  in
  check "fresh installation" None "null";
  write legacy "not JSON: never read";
  check "warn before the first bound restore" None
    {|{"state":"legacy-only","default_layout":"legacy"}|};
  check "empty selector is implicit" (Some "")
    {|{"state":"legacy-only","default_layout":"legacy"}|};
  check "explicit redirect missing target" (Some folder)
    {|{"state":"legacy-only","default_layout":"redirected"}|};
  check "normalized redirect missing directory" (Some (folder ^ "/."))
    {|{"state":"legacy-only","default_layout":"redirected"}|};
  Unix.mkdir folder 0o700;
  write target "different, also not JSON";
  Unix.chmod legacy 0o000;
  Unix.chmod target 0o000;
  check "distinct unreadable files, no content access" None
    {|{"state":"split","default_layout":"legacy"}|};
  check "distinct files, explicit redirect" (Some folder)
    {|{"state":"split","default_layout":"redirected"}|};
  let alias = Filename.concat home "same-folder" in
  Unix.symlink folder alias;
  check "directory alias" (Some alias)
    {|{"state":"split","default_layout":"redirected"}|};
  let other = Filename.concat home "other" in
  Unix.mkdir other 0o700;
  check "unrelated explicit profile" (Some other) "null";
  let child = Filename.concat other "child" in
  Unix.mkdir child 0o700;
  Unix.mkdir (Filename.concat other ".claude") 0o700;
  let linked_child = Filename.concat home "linked-child" in
  Unix.symlink child linked_child;
  check "parent after a symlink is not lexical" (Some (linked_child ^ "/../.claude")) "null";
  check "real conventional parent still uses identity" (Some (other ^ "/../.claude"))
    {|{"state":"split","default_layout":"redirected"}|};
  check "relative selector" (Some ".claude") "null";
  check "invalid selector" (Some "/bad\000path") "null";
  Unix.unlink target;
  Unix.symlink legacy target;
  check "same file through symlink" None "null";
  Unix.unlink target;
  Unix.link legacy target;
  check "same file through hardlink" None "null";
  Unix.unlink target;
  Unix.mkfifo target 0o600;
  check "FIFO is never opened" None "null";
  Unix.unlink target;
  Unix.symlink target target;
  check "link loop is uncertain" None "null";
  Alcotest.(check string) "relative home" "null"
    (Yojson.Safe.to_string (Config_report.claude_config_layout ~getenv:(fun _ -> Some "relative")))

let () =
  Alcotest.run "config_report"
    [ ("release", [ Alcotest.test_case "release identity" `Quick release ]);
      ("claude", [ Alcotest.test_case "global config layout" `Quick claude_layout ]) ]
