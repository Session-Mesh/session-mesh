(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* launchsettings.py's rules on a temporary home. The expected texts are what
   the Python module gives for the same input (tests/launch-settings-parity
   compares the two on generated cases). *)

module J = Launch_json
module S = Launch_settings

let temp () =
  let base =
    Filename.concat (Filename.get_temp_dir_name ()) "launch-settings-test"
  in
  let dir = Printf.sprintf "%s-%d-%d" base (Unix.getpid ()) (Random.bits ()) in
  Unix.mkdir dir 0o700;
  Unix.realpath dir

let write path text =
  let oc = open_out_bin path in
  output_string oc text;
  close_out oc

let read path =
  let ic = open_in_bin path in
  let s = really_input_string ic (in_channel_length ic) in
  close_in ic;
  s

let mode path = (Unix.stat path).Unix.st_perm land 0o777

let fixture () =
  let t = temp () in
  let home = Filename.concat t "home" in
  Unix.mkdir home 0o700;
  Unix.mkdir (Filename.concat home "a") 0o700;
  Unix.mkdir (Filename.concat home "secret") 0o700;
  Unix.mkdir (Filename.concat t "outside") 0o700;
  Unix.symlink (Filename.concat t "outside") (Filename.concat home "out");
  Unix.symlink "a" (Filename.concat home "alias");
  (t, home)

let json text =
  match J.decode text with
  | Ok v -> v
  | Error _ -> Alcotest.fail ("not JSON: " ^ text)

let settings_text home roots agents v =
  Printf.sprintf {|{"v": %s, "workspace_roots": [%s], "enabled_agents": [%s]}|}
    v
    (String.concat ", "
       (List.map (fun r -> Printf.sprintf "%S" (Filename.concat home r)) roots))
    (String.concat ", " (List.map (Printf.sprintf "%S") agents))

let message = function Ok _ -> "ok" | Error e -> S.message e

(* The message shows at most 80 characters of the folder, as Python does. *)
let shown80 s = if String.length s > 80 then String.sub s 0 80 else s

let allows settings cwd =
  match S.allows_cwd settings cwd with
  | Ok b -> b
  | Error e -> Alcotest.fail (S.message e)

let test_parse () =
  let _, home = fixture () in
  let parse text = S.parse ~home (json text) in
  (match parse (settings_text home [ "a" ] [ "codex"; "claude" ] "1") with
  | Ok t ->
      Alcotest.(check string)
        "doctor"
        (Printf.sprintf
           {|{"v":1,"configured":true,"workspace_roots":["%s/a"],"enabled_agents":["claude","codex"]}|}
           home)
        (S.doctor t)
  | Error e -> Alcotest.fail (S.message e));
  List.iter
    (fun (v, expected) ->
      Alcotest.(check string)
        ("v " ^ v) expected
        (message (parse (settings_text home [ "a" ] [ "pi" ] v))))
    [
      ("1.0", "ok");
      ("true", "ok");
      ("2", "launch settings must be exactly v1");
      ({|"1"|}, "launch settings must be exactly v1");
    ];
  List.iter
    (fun (roots, agents, expected) ->
      Alcotest.(check string)
        expected expected
        (message (parse (settings_text home roots agents "1"))))
    [
      ([ "out" ], [ "pi" ], "workspace root is outside the Mesh home perimeter");
      ([ "missing" ], [ "pi" ], "workspace root is unavailable");
      ([ "a"; "alias" ], [ "pi" ], "workspace roots must be unique");
      ([ "a" ], [ "pi"; "pi" ], "enabled agents must be unique identifiers");
      ([ "a" ], [ "emacs" ], "enabled agent is not integrated");
      ([], [ "pi" ], "workspace roots and enabled agents are required");
    ];
  Alcotest.(check string)
    "relative" "workspace root must be absolute"
    (message
       (parse {|{"v": 1, "workspace_roots": ["a"], "enabled_agents": ["pi"]}|}));
  Alcotest.(check string)
    "extra field" "launch settings must be exactly v1"
    (message
       (parse
          {|{"v": 1, "workspace_roots": ["/"], "enabled_agents": ["pi"], "x": 1}|}))

let test_load_and_cwd () =
  let t, home = fixture () in
  let file = Filename.concat t "launch.json" in
  write file (settings_text home [ "a" ] [ "claude" ] "1");
  let env name = if name = S.env_name then Some file else None in
  (match S.load_with_revision ~env ~home with
  | Ok (settings, Some revision) ->
      Alcotest.(check string)
        "revision"
        (S.revision_hex (S.revision_of (read file)))
        (S.revision_hex revision);
      Alcotest.(check bool)
        "inside" true
        (allows settings (Filename.concat home "alias"));
      Alcotest.(check bool) "outside" false (allows settings home);
      Alcotest.(check bool)
        "missing" false
        (allows settings (Filename.concat home "a/none"))
  | _ -> Alcotest.fail "load");
  (match S.load_with_revision ~env:(fun _ -> None) ~home with
  | Ok (settings, None) ->
      Alcotest.(check bool) "legacy" true (allows settings "/");
      Alcotest.(check string)
        "legacy doctor"
        {|{"v":1,"configured":false,"workspace_roots":[],"enabled_agents":["agy","claude","codex","codex-yolo","copilot","gemini","opencode","pi","vibe"]}|}
        (S.doctor settings)
  | _ -> Alcotest.fail "legacy");
  let link = Filename.concat t "link.json" in
  Unix.symlink file link;
  Alcotest.(check string)
    "symlink" "MESH_LAUNCH_SETTINGS must name a physical absolute file"
    (message (S.load_with_revision ~env:(fun _ -> Some link) ~home));
  write file {|{"v": 1, "v": 1}|};
  Alcotest.(check string)
    "duplicate key" "MESH_LAUNCH_SETTINGS is not JSON"
    (message (S.load_with_revision ~env ~home))

let test_write_update () =
  let t, home = fixture () in
  let file = Filename.concat t "launch.json" in
  let initial = settings_text home [ "a" ] [ "claude" ] "1" in
  write file initial;
  Unix.chmod file 0o640;
  let env name = if name = S.env_name then Some file else None in
  let applied = Some (S.revision_of initial) in
  let hex = S.revision_hex (S.revision_of initial) in
  let agents = json {|["pi", "claude"]|} in
  let roots = json (Printf.sprintf "[%S]" (Filename.concat home "alias")) in
  let deny = [ Filename.concat home "secret" ] in
  Alcotest.(check string)
    "stale" "the settings changed since this page loaded"
    (message
       (S.write_update ~env ~home ~deny ~agents ~roots ~expected:"x" ~applied));
  Alcotest.(check string)
    "protected"
    (shown80 (Filename.concat home "secret")
    ^ ": this folder holds credentials or Mesh's own configuration and cannot \
       be a work folder")
    (message
       (S.write_update ~env ~home ~deny ~agents
          ~roots:(json (Printf.sprintf "[%S]" (Filename.concat home "secret")))
          ~expected:hex ~applied));
  Alcotest.(check string)
    "unknown agent" "unknown agent: {'a': [1, None, 1.5, 'x']}"
    (message
       (S.write_update ~env ~home ~deny
          ~agents:(json {|[{"a": [1, null, 1.5, "x"]}]|})
          ~roots ~expected:hex ~applied));
  (match
     S.write_update ~env ~home ~deny ~agents ~roots ~expected:hex ~applied
   with
  | Ok (_, revision) ->
      let text = read file in
      Alcotest.(check string)
        "bytes"
        (Printf.sprintf
           "{\n\
           \  \"v\": 1,\n\
           \  \"workspace_roots\": [\n\
           \    \"%s/a\"\n\
           \  ],\n\
           \  \"enabled_agents\": [\n\
           \    \"claude\",\n\
           \    \"pi\"\n\
           \  ]\n\
            }\n"
           home)
        text;
      Alcotest.(check int) "mode kept" 0o640 (mode file);
      Alcotest.(check string)
        "revision"
        (S.revision_hex (S.revision_of text))
        (S.revision_hex revision)
  | Error e -> Alcotest.fail (S.message e));
  Alcotest.(check string)
    "changed"
    "the settings file was edited outside Mesh; restart the server to apply it"
    (message
       (S.write_update ~env ~home ~deny ~agents ~roots ~expected:hex ~applied));
  Alcotest.(check string)
    "not configured"
    "MESH_LAUNCH_SETTINGS is not set: there is no settings file to edit"
    (message
       (S.write_update
          ~env:(fun _ -> None)
          ~home ~deny ~agents ~roots ~expected:hex ~applied))

let test_recent_folders () =
  let t, _ = fixture () in
  let file = Filename.concat t "conf/settings.json" in
  let add folders newest = S.add_recent_folders file folders ~newest in
  (match add [ "/b"; "/a/"; "/c"; "/b" ] true with
  | Ok l -> Alcotest.(check (list string)) "first" [ "/b"; "/c" ] l
  | Error e -> Alcotest.fail (S.message e));
  Alcotest.(check int) "mode" 0o600 (mode file);
  write file
    "{\"x\": [1.5, 1e20, \"\xc3\xa9\"], \"recent_folders\": [\"/z\"], \"v\": 1}";
  (match add [ "/1"; "/2"; "/3"; "/4"; "/5"; "/6"; "/7"; "/8" ] false with
  | Ok l ->
      Alcotest.(check (list string))
        "after"
        [ "/z"; "/1"; "/2"; "/3"; "/4"; "/5"; "/6"; "/7" ]
        l
  | Error e -> Alcotest.fail (S.message e));
  Alcotest.(check string)
    "other keys kept"
    "{\n\
    \  \"x\": [\n\
    \    1.5,\n\
    \    1e+20,\n\
    \    \"\xc3\xa9\"\n\
    \  ],\n\
    \  \"recent_folders\": [\n\
    \    \"/z\",\n\
    \    \"/1\",\n\
    \    \"/2\",\n\
    \    \"/3\",\n\
    \    \"/4\",\n\
    \    \"/5\",\n\
    \    \"/6\",\n\
    \    \"/7\"\n\
    \  ],\n\
    \  \"v\": 1\n\
     }\n"
    (read file);
  write file {|{"v": 2}|};
  Alcotest.(check string)
    "other version" "settings.json: written by another version of Mesh"
    (message (add [ "/a" ] true));
  Alcotest.(check string) "left as is" {|{"v": 2}|} (read file);
  write file "[]";
  Alcotest.(check string)
    "not object" "settings.json: not a JSON object"
    (message (add [ "/a" ] true))

let test_plain_folder () =
  List.iter
    (fun (value, expected) ->
      Alcotest.(check bool)
        (String.escaped
           (if String.length value > 40 then String.sub value 0 40 else value))
        expected (S.plain_folder value))
    [
      ("/a/b", true);
      ("/", true);
      ("//a", false);
      ("/a/", false);
      ("/a/../b", false);
      ("a", false);
      ("/a\xc2\x85", false);
      ("/\xe2\x80\x8b", false);
      ("/\xe2\x83\x81", false)
      (* U+20C1, assigned in Unicode 17.0, unassigned for Python *);
      ("/\xe2\xbf\xbc", false) (* U+2FFC, assigned in Unicode 15.1 *);
      ("/\xe1\xb2\x89", false) (* U+1C89, assigned in Unicode 16.0 *);
      ("/\xf0\x91\x9c\x9e", true) (* U+1171E, Mn in 15.0 *);
      ("/\xc3\xa9", true);
      ("/\xed\xa0\x80", false);
      ("/" ^ String.make 1023 'a', true);
      ("/" ^ String.make 1024 'a', false);
      ("/" ^ String.make 1022 'a' ^ "\"", false);
    ]

let test_agent_options () =
  let t, _ = fixture () in
  let file = Filename.concat t "agent-launch-options.json" in
  let write_options changes expected =
    S.write_agent_options file ~changes ~expected
  in
  let revision =
    match
      write_options
        [
          (Launch_agent.Preset.Pi, [ "--x" ]);
          (Launch_agent.Preset.Claude, [ "--model"; "o" ]);
        ]
        None
    with
    | Ok (merged, r) ->
        Alcotest.(check int) "merged" 2 (List.length merged);
        Alcotest.(check string)
          "bytes"
          "{\n\
          \  \"v\": 1,\n\
          \  \"options\": {\n\
          \    \"claude\": [\n\
          \      \"--model\",\n\
          \      \"o\"\n\
          \    ],\n\
          \    \"pi\": [\n\
          \      \"--x\"\n\
          \    ]\n\
          \  }\n\
           }\n"
          (read file);
        Alcotest.(check int) "new mode" 0o600 (mode file);
        S.revision_hex r
    | Error e -> Alcotest.fail (S.message e)
  in
  Alcotest.(check string)
    "stale" "the launch options changed since this page loaded"
    (message (write_options [] None));
  (match write_options [ (Launch_agent.Preset.Pi, []) ] (Some revision) with
  | Ok (merged, _) -> Alcotest.(check int) "removed" 1 (List.length merged)
  | Error e -> Alcotest.fail (S.message e));
  write file {|{"v": 1, "options": {"emacs": ["-q"]}}|};
  Alcotest.(check string)
    "unknown preset"
    "agent-launch-options.json: 'emacs' is not a known agent preset"
    (message (S.load_agent_options file));
  write file {|{"v": 1, "options": {"pi": ["a\nb"]}}|};
  Alcotest.(check string)
    "invalid token" "agent-launch-options.json: 'pi' has an invalid token list"
    (message (S.load_agent_options file))

let test_python_text () =
  List.iter
    (fun (value, expected) ->
      Alcotest.(check string) expected expected (S.python_repr value))
    [
      ("a", "'a'");
      ("it's", "\"it's\"");
      ("'\"", "'\\'\"'");
      ("\t\x7f\xc2\x85\xc2\xa0\xc3\xa9", "'\\t\\x7f\\x85\\xa0\xc3\xa9'");
      ( "\xe2\x80\x8b\xf0\x9f\x98\x80\xf3\xa0\x80\x81",
        "'\\u200b\xf0\x9f\x98\x80\\U000e0001'" );
    ];
  Alcotest.(check string) "normpath" "//a/c" (S.normpath "//a/./b/../c/");
  Alcotest.(check string) "normpath root" "/" (S.normpath "/../..");
  Alcotest.(check string) "pathlib" "/a/b" (S.pathlib "///a//./b/")

let test_realpath () =
  let t, home = fixture () in
  let real = Result.get_ok in
  Alcotest.(check string)
    "link" (Filename.concat home "a")
    (real (S.realpath ~strict:true (Filename.concat home "alias")));
  Alcotest.(check string)
    "dotdot" home
    (real (S.realpath ~strict:true (Filename.concat home "alias/..")));
  Alcotest.(check bool)
    "missing strict" true
    (Result.is_error (S.realpath ~strict:true (Filename.concat home "none")));
  Alcotest.(check string)
    "missing lax"
    (Filename.concat home "none/x")
    (real (S.realpath ~strict:false (Filename.concat home "none/x")));
  write (Filename.concat t "f") "";
  (* Python 3.12 does not check that a component before [..] is a directory *)
  Alcotest.(check string)
    "file then dotdot" t
    (real (S.realpath ~strict:true (Filename.concat t "f/..")));
  Alcotest.(check bool)
    "file then name" true
    (Result.is_error (S.realpath ~strict:true (Filename.concat t "f/x")));
  Unix.symlink "loop" (Filename.concat t "loop");
  Alcotest.(check bool)
    "loop strict" true
    (Result.is_error (S.realpath ~strict:true (Filename.concat t "loop")));
  Alcotest.(check string)
    "loop lax" (Filename.concat t "loop")
    (real (S.realpath ~strict:false (Filename.concat t "loop")));
  Alcotest.(check string)
    "loop lax, rest kept then normalised" (Filename.concat t "f")
    (real (S.realpath ~strict:false (Filename.concat t "loop/../f")))

(* Python 3.12 raises RuntimeError on a loop, which launchsettings.py does not
   catch: each such place is an error, never an acceptance. *)
let test_symlink_loop () =
  let t, home = fixture () in
  Unix.symlink "loop" (Filename.concat home "loop");
  write (Filename.concat home "file.txt") "";
  let loop = Filename.concat home "loop" in
  let looped = "Symlink loop from '" ^ loop ^ "'" in
  let parse text = S.parse ~home (json text) in
  Alcotest.(check string)
    "root" looped
    (message (parse (settings_text home [ "a"; "loop" ] [ "pi" ] "1")));
  Alcotest.(check string)
    "home" looped
    (message
       (S.parse ~home:loop (json (settings_text home [ "a" ] [ "pi" ] "1"))));
  (* Python 3.12 resolves these, 3.13+ refuses them (ENOTDIR): refused. *)
  Unix.symlink "file.txt" (Filename.concat home "flink");
  Unix.symlink "file.txt/" (Filename.concat home "fslash");
  Unix.symlink "file.txt/." (Filename.concat home "fdot");
  List.iter
    (fun root ->
      Alcotest.(check string)
        ("not a directory then more: " ^ root)
        "workspace root is unavailable"
        (message (parse (settings_text home [ root ] [ "pi" ] "1"))))
    [ "file.txt/.."; "file.txt/../a"; "flink/.."; "a/../file.txt/.." ];
  Alcotest.(check string)
    "a link to a file is a file"
    "workspace root is outside the Mesh home perimeter"
    (message (parse (settings_text home [ "flink" ] [ "pi" ] "1")));
  let validate ?(deny = []) roots =
    S.validate_update ~home ~deny ~agents:(J.List [ J.String "pi" ])
      ~roots:
        (J.List (List.map (fun r -> J.String (Filename.concat home r)) roots))
  in
  Alcotest.(check string)
    "validate root, no prefix" looped
    (message (validate [ "loop" ]));
  Alcotest.(check string)
    "validate deny" looped
    (message (validate ~deny:[ loop ] [ "a" ]));
  Alcotest.(check string)
    "deny after a looping rest"
    ("Symlink loop from '" ^ loop ^ "/x'")
    (message (validate ~deny:[ loop ^ "/x" ] [ "a" ]));
  Alcotest.(check string)
    "deny unused without a resolved root" "/x: workspace root is unavailable"
    (message
       (S.validate_update ~home ~deny:[ loop ]
          ~agents:(J.List [ J.String "pi" ]) ~roots:(J.List [ J.String "/x" ])));
  Alcotest.(check string)
    "deny resolved past the loop" "ok"
    (message (validate ~deny:[ loop ^ "/../secret" ] [ "a" ]));
  (* home/loop/../alias: home/alias for 3.12, home/a for 3.13+: both
     protected. *)
  List.iter
    (fun root ->
      Alcotest.(check string)
        ("deny past a loop then dotdot: " ^ root)
        (shown80 (Filename.concat home root)
       ^ ": this folder holds credentials or Mesh's own configuration and \
          cannot be a work folder")
        (message (validate ~deny:[ loop ^ "/../alias" ] [ root ])))
    [ "a"; "alias" ];
  (match S.deny_places [ loop ^ "/../alias" ] with
  | Ok places ->
      Alcotest.(check bool)
        "3.12 form" true
        (S.protected (Filename.concat home "x")
           (Filename.concat home "alias/y")
           places);
      Alcotest.(check bool)
        "3.13+ form" true
        (S.protected (Filename.concat home "x")
           (Filename.concat home "a/y")
           places);
      Alcotest.(check bool)
        "elsewhere" false
        (S.protected (Filename.concat home "x")
           (Filename.concat home "secret")
           places)
  | Error e -> Alcotest.fail (S.message e));
  let file = Filename.concat t "launch.json" in
  write file (settings_text home [ "a" ] [ "claude" ] "1");
  let env name = if name = S.env_name then Some file else None in
  match S.load_from_env ~env ~home with
  | Ok settings ->
      Alcotest.(check string)
        "allows" looped
        (message (S.allows_cwd settings (loop ^ "/x")));
      let a = Filename.concat home "a" in
      write (Filename.concat a "f") "";
      Unix.symlink "f/" (Filename.concat a "fslash");
      List.iter
        (fun (cwd, expected) ->
          Alcotest.(check bool)
            ("allows " ^ cwd) true
            (S.allows_cwd settings (Filename.concat a cwd) = Ok expected))
        [ ("f", true); ("f/..", false); ("fslash", false); ("f/x", false) ];
      Alcotest.(check bool)
        "unconfigured never resolves" true
        (S.allows_cwd S.unconfigured loop = Ok true)
  | Error e -> Alcotest.fail (S.message e)

(* Python 3.12 recurses once per nested link and raises RecursionError near
   1000 (about 990 from the top of the stack): refused from 900. *)
let test_symlink_depth () =
  let _, home = fixture () in
  for i = 1 to 950 do
    Unix.symlink
      (if i = 1 then "a" else Printf.sprintf "l%d" (i - 1))
      (Filename.concat home (Printf.sprintf "l%d" i))
  done;
  let link n = Filename.concat home (Printf.sprintf "l%d" n) in
  let parse n =
    S.parse ~home
      (J.Object
         [
           ("v", J.Int 1);
           ("workspace_roots", J.List [ J.String (link n) ]);
           ("enabled_agents", J.List [ J.String "pi" ]);
         ])
  in
  Alcotest.(check string) "800 links" "ok" (message (parse 800));
  Alcotest.(check string)
    "950 links" "maximum recursion depth exceeded"
    (message (parse 950));
  Alcotest.(check bool)
    "realpath" true
    (Result.is_error (S.realpath ~strict:false (link 950)))

let test_declared_catalogue () =
  let module C = S.With_catalogue (struct let presets = [ "fixture-cli"; "codex" ] end) in
  let root, home = fixture () in
  let initial = settings_text home [ "a" ] [ "fixture-cli" ] "1" in
  let settings = match C.parse ~home (json initial) with Ok value -> value | Error error -> Alcotest.fail (S.message error) in
  Alcotest.(check (list string)) "declared default catalogue" [ "codex"; "fixture-cli" ] (C.enabled_agents S.unconfigured);
  Alcotest.(check (list string)) "configured extension does not enable another client" [ "fixture-cli" ] (C.enabled_agents settings);
  Alcotest.(check bool) "legacy parser stays closed to undeclared names" true (Result.is_error (S.parse ~home (json initial)));
  Alcotest.(check bool) "directory policy is unchanged" true (allows settings (Filename.concat home "a"));
  Alcotest.(check bool) "escaping directory stays refused" false (allows settings (Filename.concat root "outside"));
  let file = Filename.concat root "declared-launch.json" in
  write file initial; Unix.chmod file 0o640;
  let env name = if name = S.env_name then Some file else None in
  let _, applied = C.load_with_revision ~env ~home |> Result.get_ok in
  let expected = S.revision_hex (Option.get applied) in
  let _, next = C.write_update ~env ~home ~deny:[] ~agents:(json {|["fixture-cli", "codex"]|})
    ~roots:(json (Printf.sprintf "[%S]" (Filename.concat home "alias"))) ~expected ~applied |> Result.get_ok in
  Alcotest.(check int) "atomic settings update retains file mode" 0o640 (mode file);
  let contents = read file in
  Alcotest.(check bool) "settings revisions still fence concurrent writes" true
    (Result.is_error (C.write_update ~env ~home ~deny:[] ~agents:(json {|["fixture-cli"]|})
      ~roots:(json (Printf.sprintf "[%S]" home)) ~expected ~applied));
  Alcotest.(check string) "stale write changes nothing" contents (read file);
  Alcotest.(check bool) "revision advanced" true (S.revision_hex next <> expected);
  let options = Filename.concat root "declared-options.json" in
  let saved, revision = C.write_agent_options options ~changes:[ "fixture-cli", [ "--work"; "one" ] ]
    ~expected:None |> Result.get_ok in
  let expected_options = Some (S.revision_hex revision) in
  Alcotest.(check bool) "extension options round trip" true
    (C.load_agent_options options = Ok (saved, Some revision));
  let contents = read options in
  List.iter (fun changes ->
    Alcotest.(check bool) "undeclared deletions and invalid tokens are refused" true
      (Result.is_error (C.write_agent_options options ~changes ~expected:expected_options));
    Alcotest.(check string) "invalid options never reach storage" contents (read options))
    [ [ "unknown", [] ]; [ "fixture-cli", [ "bad\noption" ] ] ];
  Alcotest.(check bool) "stale option revision is refused" true
    (Result.is_error (C.write_agent_options options ~changes:[ "fixture-cli", [] ] ~expected:(Some "stale")));
  let removed, _ = C.write_agent_options options ~changes:[ "fixture-cli", [] ] ~expected:expected_options |> Result.get_ok in
  Alcotest.(check bool) "empty options remove only the declared preset" true (removed = [])

let () =
  Random.self_init ();
  Alcotest.run "launch_settings"
    [
      ( "launchsettings",
        [
          Alcotest.test_case "parse" `Quick test_parse;
          Alcotest.test_case "declared catalogue and atomic options" `Quick test_declared_catalogue;
          Alcotest.test_case "load and cwd" `Quick test_load_and_cwd;
          Alcotest.test_case "write update" `Quick test_write_update;
          Alcotest.test_case "recent folders" `Quick test_recent_folders;
          Alcotest.test_case "plain folder" `Quick test_plain_folder;
          Alcotest.test_case "agent options" `Quick test_agent_options;
          Alcotest.test_case "python text" `Quick test_python_text;
          Alcotest.test_case "realpath" `Quick test_realpath;
          Alcotest.test_case "symlink loop" `Quick test_symlink_loop;
          Alcotest.test_case "symlink depth" `Quick test_symlink_depth;
        ] );
    ]
