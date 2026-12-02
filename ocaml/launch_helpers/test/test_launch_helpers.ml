(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The launch helpers on the in-memory system (Mem_sys): the lines, the files
   they leave and the refusals, with values taken from server.py's behaviour.
   The comparison with server.py itself, on the real file system, is
   tests/launch-helpers-differential.test.ts. *)

open Lh_types

let hooks =
  match
    Launch_json.decode
      {|{"consumers": [{"name": "state", "program": "mesh-event"},
          {"name": "project_context", "program": "work-read", "args": ["context", "--format"], "switch": "MESH_PROJECT_HOOKS"}],
         "sources": [
          {"agent": "claude", "timeout": {"value": 5}, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "codex", "timeout": {"value": 5}, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "gemini", "timeout": {"value": 5000}, "inject": {},
           "events": [{"event": "tool_before", "native": "BeforeTool"}, {"event": "turn_end", "native": "AfterAgent"}],
           "subscriptions": {"state": ["tool_before", "turn_end"]}},
          {"agent": "agy", "timeout": null, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "copilot", "timeout": {"value": 5}, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "vibe", "timeout": {"value": 5}, "inject": {"session_start": "vibe"},
           "events": [{"event": "session_start", "native": "session_start", "label": "session-start"},
                      {"event": "prompt_submit", "native": "pre_agent", "label": "prompt"}],
           "subscriptions": {"state": ["session_start", "prompt_submit"], "project_context": ["session_start"]}},
          {"agent": "opencode", "timeout": null, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "pi", "timeout": null, "inject": {}, "events": [], "subscriptions": {}}]}|}
  with
  | Ok v -> v
  | Error _ -> assert false

let path s = Option.get (Abs_path.of_string s)

let world ?(env = [])
    ?(installed = [ "mesh-board-mcp"; "work-mcp"; "mesh-event" ]) () =
  let m = Mem_sys.create () in
  List.iter
    (fun p -> Mem_sys.add_file ~mode:0o755 m ("/mesh/bin/" ^ p) "")
    installed;
  Mem_sys.add_dir ~mode:0o700 m "/conf";
  Mem_sys.add_dir ~mode:0o700 m "/run/session-mesh";
  Mem_sys.add_dir m "/work";
  let process_env =
    [
      ("HOME", "/home/u");
      ("PATH", "/usr/bin:/bin");
      ("MESH_BIN_DIR", "/mesh/bin");
    ]
    @ env
  in
  let install =
    match
      Launch_install.load
        ~env:(fun k -> List.assoc_opt k process_env)
        ~source_dir:"/src" ~hooks
    with
    | Ok i -> i
    | Error _ -> assert false
  in
  let config =
    {
      install;
      conf_dir = path "/conf";
      port = Option.get (Port.of_int 4242);
      source_dir = path "/src";
      pty_socket = path "/run/session-mesh/ptyhost.sock";
      linux = true;
      process_env = Env.of_list process_env;
      sys = Mem_sys.sys m;
    }
  in
  (m, config)

let line (l : Shell_line.t) = (l :> string)
let check_s = Alcotest.(check string)

let check_mode m p expected =
  Alcotest.(check (option int)) p (Some expected) (Mem_sys.mode m p)

let check_error expected_code expected_text = function
  | Ok _ -> Alcotest.fail "expected a refusal"
  | Error e ->
      Alcotest.(check int) "status" expected_code (Lh_error.code e);
      check_s "text" expected_text (Lh_error.text e)

let reach () =
  let _, c =
    world
      ~env:
        [
          ("MESH_MCP_TRACE_JOURNAL", "/t.jsonl");
          ("MESH_MCP_TRACE_PLUGIN", "rel");
        ]
      ()
  in
  Alcotest.(check (list (pair string string)))
    "reach"
    [
      ("MESH_CONF_DIR", "/conf");
      ("MESH_PORT", "4242");
      ("MESH_MCP_TRACE_JOURNAL", "/t.jsonl");
    ]
    (Lh_common.Reach.to_list (Lh_common.mesh_reach_env c))

let copilot () =
  let m, c = world () in
  Mem_sys.add_file m "/src/copilot-mesh-plugin/hooks/hooks.json" "{}";
  (match Lh_copilot.copilot_command c "copilot --x" with
  | Ok l ->
      check_s "line"
        ("env MESH_EVENT_BIN=/mesh/bin/mesh-event copilot --x \
          --additional-mcp-config "
       ^ "'{\"mcpServers\":{\"mesh-board\":{\"type\":\"local\",\"command\":\"/mesh/bin/mesh-board-mcp\",\"args\":[],"
       ^ "\"env\":{\"MESH_CONF_DIR\":\"/conf\",\"MESH_PORT\":\"4242\"}},\"mesh-work\":{\"type\":\"local\","
       ^ "\"command\":\"/mesh/bin/work-mcp\",\"args\":[],\"env\":{\"WL_AGENT\":\"copilot\"}}}}' "
       ^ "--plugin-dir /src/copilot-mesh-plugin")
        (line l)
  | Error e -> Alcotest.fail (Lh_error.text e));
  check_error 400 "Non-canonical Copilot command"
    (Lh_copilot.copilot_command c "gh copilot");
  Alcotest.(check int)
    "unbalanced quote" 500
    (match Lh_copilot.copilot_command c "copilot 'x" with
    | Error e -> Lh_error.code e
    | Ok _ -> 0)

let gemini_overlay () =
  let m, c = world () in
  Mem_sys.add_file m "/home/u/.gemini/settings.json"
    {|{"hooks": {"BeforeTool": [{"hooks": [{"command": "/old/mesh-event gemini >/dev/null 2>&1 || true"}]}, {"hooks": [{"command": "/old/mesh-event gemini"}, {"command": "mine"}]}]}, "a": 1, "a": 2}|};
  Mem_sys.add_file m "/home/u/.gemini/GEMINI.md" "m";
  Mem_sys.add_file m "/home/u/.gemini/trustedFolders.json" "{}";
  Mem_sys.add_link m "/conf/gemini-home/.gemini/gone" "/home/u/.gemini/gone";
  Mem_sys.add_link m "/conf/gemini-home/.gemini/trustedFolders.json"
    "/home/u/.gemini/trustedFolders.json";
  m.names <- [ "tmp00001" ];
  (match Lh_gemini.gemini_command c "gemini -y" with
  | Ok l ->
      check_s "line"
        "env GEMINI_CLI_HOME=/conf/gemini-home \
         GEMINI_CLI_TRUSTED_FOLDERS_PATH=/home/u/.gemini/trustedFolders.json \
         gemini -y"
        (line l)
  | Error e -> Alcotest.fail (Lh_error.text e));
  let hook =
    {|{"hooks":[{"type":"command","command":"/mesh/bin/mesh-event gemini >/dev/null 2>&1 || true","timeout":5000}]}|}
  in
  Alcotest.(check (option string))
    "settings"
    (Some
       ({|{"hooks":{"BeforeTool":[{"hooks":[{"command":"mine"}]},|} ^ hook
      ^ {|],"AfterAgent":[|} ^ hook
      ^ {|]},"a":2,"mcpServers":{"mesh-board":{"command":"/mesh/bin/mesh-board-mcp","args":[],"env":{"MESH_SESSION_TOKEN":"$MESH_SESSION_TOKEN","MESH_CONF_DIR":"/conf","MESH_PORT":"4242"}},"mesh-work":{"command":"/mesh/bin/work-mcp","args":[],"env":{"MESH_SESSION":"$MESH_SESSION","WL_HOME":"$WL_HOME","WL_AGENT":"gemini"}}}}|}
       ))
    (Mem_sys.data m "/conf/gemini-home/.gemini/settings.json");
  check_mode m "/conf/gemini-home/.gemini/settings.json" 0o600;
  Alcotest.(check (option string))
    "linked" (Some "/home/u/.gemini/GEMINI.md")
    (Mem_sys.link m "/conf/gemini-home/.gemini/GEMINI.md");
  Alcotest.(check (option string))
    "stale link removed" None
    (Mem_sys.link m "/conf/gemini-home/.gemini/gone");
  Alcotest.(check (option string))
    "trust file not linked" None
    (Mem_sys.link m "/conf/gemini-home/.gemini/trustedFolders.json")

let gemini_refusals () =
  let m, c = world () in
  Mem_sys.add_file m "/home/u/.gemini/settings.json" {|{"a": [1, NaN]}|};
  check_error 503
    "Gemini settings: the user's settings.json could not be read as JSON (NaN \
     is not JSON)"
    (Lh_gemini.gemini_command c "gemini");
  Mem_sys.add_file m "/home/u/.gemini/settings.json"
    {|{"hooks": {"AfterAgent": 1}}|};
  check_error 503 "Gemini settings: Gemini settings: a hook event is not a list"
    (Lh_gemini.gemini_command c "gemini");
  Mem_sys.add_link m "/home/u/.gemini/settings.json" "/nowhere";
  check_error 503
    "Gemini settings: the user's settings.json is a link to nothing"
    (Lh_gemini.gemini_command c "gemini");
  let m, c = world () in
  Mem_sys.add_dir ~mode:0o500 m "/conf/gemini-home";
  check_error 503
    "Gemini settings: [Errno 13] Permission denied: '/conf/gemini-home/.gemini'"
    (Lh_gemini.gemini_command c "gemini");
  match Lh_gemini.gemini_command c "gemini" with
  | Error (Gemini_settings_refused _) -> ()
  | Error _ | Ok _ -> Alcotest.fail "a Gemini refusal is GeminiSettingsRefused"

let vibe_hooks () =
  let m, c = world () in
  m.tokens <- [ "0123456789abcdef01234567" ];
  Mem_sys.add_file m "/home/u/.vibe/config.toml"
    "[[mcp_servers]]\nname = \"mesh-board\"\ndisabled_tools = [\"demo_open\"]\n";
  match Lh_vibe.prepare_vibe c "vibe --x" ~cwd:"/work" with
  | Error e -> Alcotest.fail (Lh_error.text e)
  | Ok launch ->
      let dir = "/conf/mesh-vibe-hooks/vibe-0123456789abcdef01234567" in
      Alcotest.(check (option string))
        "id" (Some "vibe-0123456789abcdef01234567")
        (Option.map Lh_vibe.Launch_id.to_string launch.hooks);
      check_mode m dir 0o500;
      check_mode m (dir ^ "/.vibe") 0o500;
      check_mode m (dir ^ "/.vibe/hooks.toml") 0o400;
      check_mode m "/conf/mesh-vibe-hooks" 0o700;
      Alcotest.(check (option string))
        "hooks.toml"
        (Some
           "[[hooks]]\n\
            name = \"session-mesh-session-start\"\n\
            type = \"session_start\"\n\
            command = \"/mesh/bin/mesh-event vibe\"\n\
            timeout = 5\n\n\
            [[hooks]]\n\
            name = \"session-mesh-prompt\"\n\
            type = \"pre_agent\"\n\
            command = \"/mesh/bin/mesh-event vibe\"\n\
            timeout = 5\n")
        (Mem_sys.data m (dir ^ "/.vibe/hooks.toml"));
      let value =
        {|[{"name":"mesh-board","transport":"stdio","command":"/mesh/bin/mesh-board-mcp","args":[],"env":{"MESH_CONF_DIR":"/conf","MESH_PORT":"4242","MESH_SESSION_TOKEN":"|}
      in
      let script =
        Printf.sprintf
          "export VIBE_MCP_SERVERS=%s\"$MESH_SESSION_TOKEN\"%s; exec \"$@\""
          (Launch_shlex.quote value)
          (Lh_vibe.shell_words
             {|"},"disabled_tools":["demo","demo_open"]},{"name":"mesh-work","transport":"stdio","command":"/mesh/bin/work-mcp","args":[],"env":{"WL_AGENT":"vibe","MESH_SESSION":"@@mesh-env:MESH_SESSION@@","WL_HOME":"@@mesh-env:WL_HOME@@"}}]|})
      in
      check_s "line"
        (Printf.sprintf "/bin/sh -c %s sh vibe --add-dir %s --x"
           (Launch_shlex.quote script)
           dir)
        (line launch.command);
      check_s "shell words" {|a"$X_Y"''"$Z"b|}
        (Lh_vibe.shell_words "a@@mesh-env:X_Y@@@@mesh-env:Z@@b");
      check_s "shell words, leading @" {|@"$A"' x'|}
        (Lh_vibe.shell_words "@@@mesh-env:A@@ x")

let vibe_refusals () =
  let m, c = world () in
  check_error 400 "Non-canonical Vibe command"
    (Lh_vibe.prepare_vibe c "vibes" ~cwd:"/work");
  m.tokens <- [ "a"; "b" ];
  Mem_sys.add_file m "/work/.vibe/config.toml"
    ("[[mcp_servers]]\nname = \"mesh-work\"\ndisabled_tools = ["
    ^ String.concat ", " (List.init 257 (Printf.sprintf "\"t%d\""))
    ^ "]\n");
  check_error 409
    "Mistral Vibe: the configuration disables 257 tools of mesh-work (at most \
     256 are repeated): no Vibe session was started"
    (Lh_vibe.prepare_vibe c "vibe" ~cwd:"/work");
  Mem_sys.add_dir m "/work/.vibe/config.toml";
  check_error 409
    "Mistral Vibe: /work/.vibe/config.toml is not a regular file: no Vibe \
     session was started"
    (Lh_vibe.prepare_vibe c "vibe" ~cwd:"/work");
  let m, c = world () in
  m.tokens <- [ "0123456789abcdef01234567" ];
  Mem_sys.add_file m "/conf/mesh-vibe-hooks" "x";
  check_error 503
    "Mistral Vibe: the hooks directory could not be prepared \
     (NotADirectoryError): no Vibe session was started"
    (Lh_vibe.prepare_vibe c "vibe" ~cwd:"/work")

let pi_program version : Mem_sys.program =
 fun args _ _ -> if args = [ "--version" ] then Ok version else Error Run_failed

let pi_runtime () =
  let m, c = world () in
  Mem_sys.add_file ~mode:0o755 m "/home/u/.local/bin/pi" "";
  m.programs <- [ ("pi", pi_program "v1.3.0\n") ];
  m.names <- [ "n1" ];
  Mem_sys.add_file m "/home/u/.pi/agent/mcp.json"
    {|{"mcpServers": {"mesh-board": {"enabled": false}, "mine": {}}, "x": 1}|};
  Mem_sys.add_dir m "/home/u/.pi/agent/sessions";
  let env = Env.of_list [ ("HOME", "/home/u"); ("PATH", "/usr/bin") ] in
  (match Lh_pi.pi_runtime c env with
  | Error e -> Alcotest.fail (Lh_error.text e)
  | Ok r ->
      check_s "executable" "/home/u/.local/bin/pi"
        (Abs_path.to_string r.executable);
      check_s "overlay" "/conf/pi-agent-overlays/session-n1"
        (Abs_path.to_string r.overlay));
  Alcotest.(check (option string))
    "mcp.json"
    (Some
       {|{"mcpServers":{"mesh-board":{"command":"/mesh/bin/mesh-board-mcp","args":[],"env":{},"exposure":"direct","enabled":false},"mine":{},"mesh-work":{"command":"/mesh/bin/work-mcp","args":[],"env":{"WL_AGENT":"pi"},"exposure":"direct","enabled":true}},"x":1}
|})
    (Mem_sys.data m "/conf/pi-agent-overlays/session-n1/mcp.json");
  check_mode m "/conf/pi-agent-overlays/session-n1/mcp.json" 0o600;
  Alcotest.(check (option string))
    "sessions linked" (Some "/home/u/.pi/agent/sessions")
    (Mem_sys.link m "/conf/pi-agent-overlays/session-n1/sessions");
  Alcotest.(check (list (pair string string)))
    "probe environment"
    [ ("HOME", "/home/u"); ("PATH", "/home/u/.local/bin:/usr/bin") ]
    (match m.runs with [ (_, env, "/") ] -> env | _ -> []);
  m.programs <- [ ("pi", pi_program "1.2.9") ];
  check_error 503
    "Pi 1.2.9 does not support Mesh MCP; Pi 1.3.0 or later required"
    (Lh_pi.pi_runtime c env);
  let _, c = world ~installed:[] () in
  check_error 503 "Pi not found in ~/.local/bin or PATH"
    (Lh_pi.pi_runtime c env)

let opencode_program ~version ~api : Mem_sys.program =
 fun args _ _ ->
  match args with
  | [ "--version" ] -> Ok version
  | "api" :: _ -> Ok api
  | _ -> Error Run_failed

let opencode () =
  let m, c = world () in
  Mem_sys.add_file ~mode:0o755 m "/home/u/.local/bin/opencode" "";
  m.programs <-
    [
      ( "opencode",
        opencode_program ~version:"opencode 2.3.0"
          ~api:
            {|[{"info":{"mcp":{"servers":{"mesh-work":{"disabled":true}}}}}]|}
      );
    ];
  m.capability <- Some (`Assoc [ ("profile_lock", `Bool true) ]);
  m.tokens <- [ "00112233" ];
  let cache = Lh_opencode.cache () in
  let r =
    {
      (Lh_opencode.default_request c ~command:"opencode") with
      profile = Some { id = "work"; context_revision = "r1" };
      helper = Some "/mesh/bin/mesh-platform";
      cwd = "/work";
    }
  in
  (match Lh_opencode.opencode_command c cache r with
  | Ok (l, None) ->
      check_s "line"
        ({|env OPENCODE_CONFIG_CONTENT='{"mcp":{"servers":{"mesh-board":{"type":"local","command":["/mesh/bin/mesh-board-mcp"],"environment":{"MESH_CONF_DIR":"/conf","MESH_PORT":"4242"}}}}}' |}
       ^ "MESH_OPENCODE_ROUTE_SOCKET=/run/session-mesh/oc-00112233.sock \
          /mesh/bin/mesh-platform accounts "
       ^ "exec-opencode-profile /conf/accounts.json work r1 \
          /home/u/.local/bin/opencode --standalone")
        (line l)
  | Ok (_, Some _) -> Alcotest.fail "no notice for 2.x"
  | Error e -> Alcotest.fail (Lh_error.text e));
  m.capability <- None;
  check_error 409 "OpenCode profile locking is unavailable"
    (Lh_opencode.opencode_command c cache r);
  check_error 409
    "OpenCode 2 would start an empty conversation: the conversation is not in \
     OpenCode's store, resume refused"
    (Lh_opencode.opencode_command c cache
       { r with profile = None; command = "opencode --session ses_abc" });
  let versions =
    List.length
      (List.filter (fun (argv, _, _) -> List.mem "--version" argv) m.runs)
  in
  Alcotest.(check int) "version read once (cache)" 1 versions;
  let m, c = world () in
  Mem_sys.add_file ~mode:0o755 m "/home/u/.local/bin/opencode" "";
  m.programs <- [ ("opencode", opencode_program ~version:"3.0.0" ~api:"[]") ];
  let cache = Lh_opencode.cache () in
  (match
     Lh_opencode.opencode_command c cache
       (Lh_opencode.default_request c ~command:"opencode -m x")
   with
  | Ok (l, Some n) ->
      check_s "bare"
        "env -u MESH_SESSION_TOKEN /home/u/.local/bin/opencode -m x" (line l);
      check_s "notice" "opencode-unsupported" (Lh_opencode.notice_to_string n)
  | Ok (_, None) | Error _ ->
      Alcotest.fail "an unsupported OpenCode is launched bare with a notice");
  check_error 409
    "This OpenCode version is not supported by session-mesh (only 1.x and 2.x \
     are): a conversation cannot be resumed"
    (Lh_opencode.opencode_command c cache
       (Lh_opencode.default_request c ~command:"opencode -c"));
  check_s "uri" "file:///a%20b/%C3%A9~.ts"
    (Lh_opencode.file_uri "/a b/\xc3\xa9~.ts")

let opencode_launch_preflight () =
  let executable = "/home/u/.local/bin/opencode" in
  let install version =
    let m, c = world () in
    Mem_sys.add_file ~mode:0o755 m executable "";
    m.programs <- [ ("opencode", opencode_program ~version ~api:"[]") ];
    (m, c)
  in
  let expect_command label suffix = function
    | Ok (command, None) ->
        Alcotest.(check bool) (label ^ ": " ^ line command) true
          (String.ends_with ~suffix (line command))
    | Ok (_, Some _) -> Alcotest.fail (label ^ ": unexpected notice")
    | Error e -> Alcotest.fail (label ^ ": " ^ Lh_error.text e)
  in
  let m, c = install "2.3.0" in
  let cache = Lh_opencode.cache () in
  let looked_up = ref [] in
  let sys =
    {
      c.sys with
      opencode_session_exists =
        (fun id _ -> looked_up := id :: !looked_up; String.equal id "target");
    }
  in
  let c = { c with sys } in
  let request ~fresh command = { (Lh_opencode.default_request c ~command) with fresh } in
  let run r = Lh_opencode.opencode_command c cache r in
  List.iter
    (fun option ->
      check_error 409 "OpenCode 2 cannot use a model option on a new session"
        (run (request ~fresh:true ("opencode --session target " ^ option))))
    [ "--model provider/model"; "-m provider/model"; "--model=provider/model"; "-m=provider/model" ];
  Alcotest.(check (list string)) "model refusal precedes the session lookup" [] !looked_up;
  Alcotest.(check (list (list string))) "only the executable's version was probed"
    [ [ executable; "--version" ] ] (List.map (fun (argv, _, _) -> argv) m.runs);
  expect_command "model-looking prompt" (executable ^ " --standalone --prompt --model")
    (run (request ~fresh:true "opencode --prompt --model"));
  expect_command "resume drops the saved model"
    (executable ^ " --standalone --prompt --session=other -s=target")
    (run (request ~fresh:false "opencode --model provider/model --prompt --session=other -s=target"));
  Alcotest.(check (list string)) "preflight only checks the actual resume selector"
    [ "target" ] !looked_up;
  m.capability <- Some (`Assoc [ ("profile_lock", `Bool true) ]);
  m.tokens <- [ "00112233" ];
  expect_command "fresh profile keeps its launcher binding"
    ("/mesh/bin/mesh-platform accounts exec-opencode-profile /conf/accounts.json work r1 "
     ^ executable ^ " --standalone --prompt --model")
    (run
       { (request ~fresh:true "opencode --prompt --model") with
         profile = Some { id = "work"; context_revision = "r1" };
         require_v2 = true;
         require_lock = true;
         helper = Some "/mesh/bin/mesh-platform" });
  let _, c = install "1.4.2" in
  expect_command "OpenCode 1 fresh launch keeps the model"
    (executable ^ " --model provider/model")
    (Lh_opencode.opencode_command c (Lh_opencode.cache ())
       { (Lh_opencode.default_request c ~command:"opencode --model provider/model") with fresh = true })

let () =
  Alcotest.run "launch_helpers"
    [
      ( "helpers",
        [
          Alcotest.test_case "reach" `Quick reach;
          Alcotest.test_case "copilot" `Quick copilot;
          Alcotest.test_case "gemini overlay" `Quick gemini_overlay;
          Alcotest.test_case "gemini refusals" `Quick gemini_refusals;
          Alcotest.test_case "vibe hooks" `Quick vibe_hooks;
          Alcotest.test_case "vibe refusals" `Quick vibe_refusals;
          Alcotest.test_case "pi runtime" `Quick pi_runtime;
          Alcotest.test_case "opencode" `Quick opencode;
          Alcotest.test_case "opencode launch preflight" `Quick opencode_launch_preflight;
        ] );
    ]
