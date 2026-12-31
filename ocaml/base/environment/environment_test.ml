(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Mesh_environment

let queue () =
  let read_as raw key = read ~getenv:(fun _ -> raw) key in
  List.iter (fun (raw, expected) ->
      Alcotest.(check int) "limit" expected (read_as raw queue_limit))
    [None, 1024; Some " 1 ", 1; Some "0", 1024; Some "1025", 1024];
  List.iter (fun (raw, expected) ->
      Alcotest.(check (float 0.)) "seconds" expected (read_as (Some raw) queue_timeout))
    [" 1 ", 1.; "60", 60.; "nan", 15.; "inf", 15.; "0", 15.; "61", 15.];
  let value = ref "0" in
  let getenv key =
    Alcotest.(check string) "name" "MESH_CODEX_QUEUE_WAKE" key;
    Some !value
  in
  Alcotest.(check bool) "disabled" false (read ~getenv queue_wake);
  value := " 0 ";
  Alcotest.(check bool) "reread" true (read ~getenv queue_wake)

let observation () =
  let script = ref "/entry" in
  let getenv = function
    | "MESH_PROJECT_OBSERVATION_ENTRY" -> Some !script
    | "MESH_PROJECT_OBSERVATION_RUNTIME" -> Some "/runtime"
    | _ -> assert false
  in
  let startup = observation_runtime ~getenv () in
  script := "relative";
  let check = Alcotest.(check (option (pair string string))) in
  check "startup pair" (Some ("/runtime", "/entry")) startup;
  check "next startup" None (observation_runtime ~getenv ())

let lifeline () =
  let parse value =
    read ~getenv:(fun name ->
        Alcotest.(check string) "key" "MESH_CONVERSATION_LIFELINE" name;
        value) conversation_lifeline
  in
  Alcotest.(check bool) "missing" true (parse None = Absent);
  List.iter (fun raw ->
      Alcotest.(check bool) "refused" true (parse (Some raw) = Invalid))
    [""; "2:1:2"; "3:x:1"; "3:1"; "3:1:2:3"; "3:1:"];
  Alcotest.(check bool) "pipe" true (parse (Some "3:4:5") = Pipe (3, 4, 5))

let worklog () =
  let read_as raw key = read ~getenv:(fun _ -> Some raw) key in
  Alcotest.(check (option string)) "raw empty home" (Some "") (read_as "" home);
  Alcotest.(check (option string)) "empty override" None (read_as "" wl_home);
  Alcotest.(check (option string)) "spaces preserved" (Some " ") (read_as " " wl_agent);
  List.iter (fun (raw, expected) ->
      Alcotest.(check (float 0.)) "lock timeout" expected (read_as raw wl_timeout))
    ["", 30.; "nan", 30.; "-inf", 30.; "-1", 0.; "2.5", 2.5]

let work_identity () =
  let empty key = read ~getenv:(fun _ -> Some "") key in
  Alcotest.(check bool) "debug by presence" true (empty work_debug);
  Alcotest.(check bool) "debug absent" false (read ~getenv:(fun _ -> None) work_debug);
  Alcotest.(check (option string)) "raw session" (Some "") (empty mesh_session);
  List.iter (fun key ->
      Alcotest.(check (option string)) "empty marker" None (empty key))
    [claude_code; claude_entrypoint; codex_thread]

let tracker_scope () =
  let getenv name = Some name in
  List.iter (fun name ->
      Alcotest.(check (option string)) "tracker setting" (Some name) (tracker_only ~getenv name))
    ["HOME"; "WL_HOME"; "WL_HOST"; "WL_NOW"; "WL_LOCK_TIMEOUT"];
  List.iter (fun name ->
      Alcotest.(check (option string)) "identity never queried" None
        (tracker_only ~getenv:(fun _ -> Alcotest.fail "unexpected identity lookup") name))
    ["MESH_SESSION"; "WL_SESSION"; "WL_AGENT"; "CODEX_THREAD_ID"; "OTHER"]

let data_home () =
  let value = ref None in
  let getenv key =
    Alcotest.(check string) "data root" "XDG_DATA_HOME" key;
    !value
  in
  List.iter (fun raw ->
      value := raw;
      Alcotest.(check (option string)) "unmodified profile path" raw (read ~getenv xdg_data_home))
    [None; Some ""; Some "/profile/"; Some " /profile"; Some "/profile"]

let trace_settings () =
  let check_raw key expected value =
    let getenv name =
      Alcotest.(check string) "setting" expected name;
      value
    in
    Alcotest.(check (option string)) "raw input" value (read ~getenv key)
  in
  List.iter (fun value ->
      check_raw trace_journal "MESH_MCP_TRACE_JOURNAL" value;
      check_raw session_token "MESH_SESSION_TOKEN" value)
    [None; Some ""; Some " "; Some "relative"; Some "/journal"]

let raw_paths () =
  List.iter (fun (key, expected) ->
      List.iter (fun raw ->
          let getenv name =
            Alcotest.(check string) "directory key" expected name;
            raw
          in
          Alcotest.(check (option string)) "unmodified directory" raw (read ~getenv key))
        [None; Some ""; Some "/"; Some "relative"; Some " /dir "])
    [home, "HOME"; conf_dir, "MESH_CONF_DIR"]

let connector_settings () =
  List.iter (fun (key, expected) ->
      let getenv name =
        Alcotest.(check string) "connector key" expected name;
        None
      in
      Alcotest.(check (option string)) "absent" None (read ~getenv key);
      List.iter (fun raw ->
          Alcotest.(check (option string)) "unchanged" (Some raw) (read ~getenv:(fun _ -> Some raw) key))
        [""; " "; "0x1e0a"; " /file"; "https://example.invalid/?x"])
    [port, "MESH_PORT"; notes_url, "MESH_NOTES_MCP_URL";
     notes_token_file, "MESH_NOTES_TOKEN_FILE"]

let update_settings () =
  let source = update_source ~getenv:(fun name -> Some name) in
  List.iter (fun name ->
      Alcotest.(check (option string)) "update source" (Some name) (source name))
    ["MESH_UPDATE_DEBUG"; "MESH_UPDATE_CHECK"; "MESH_UPDATE_NOTICE";
     "MESH_CONF_DIR"; "MESH_CACHE_DIR"; "HOME"];
  Alcotest.(check (option string)) "unrelated" None (source "OTHER");
  List.iter (fun raw ->
      let getenv _ = raw in
      Alcotest.(check bool) "debug" (raw = Some "1") (read ~getenv update_debug);
      Alcotest.(check bool) "check" (raw <> Some "0") (read ~getenv update_check);
      Alcotest.(check (option string)) "level" raw (read ~getenv update_notice))
    [None; Some ""; Some "0"; Some "1"; Some " 0"; Some "1 "; Some "off"]

let runner_settings () =
  List.iter (fun (key, expected) ->
      List.iter (fun raw ->
          let getenv name =
            Alcotest.(check string) "runner key" expected name;
            raw
          in
          Alcotest.(check (option string)) "unmodified" raw (read ~getenv key))
        [None; Some ""; Some " "; Some "relative"; Some "/file"])
    [trace_plugin, "MESH_MCP_TRACE_PLUGIN"; history_db, "MESH_HISTORY_DB"];
  Alcotest.(check (option string)) "unrelated" None (directory_source "PATH")

let cli_paths () =
  List.iter (fun (raw, expected) ->
      let source = cli_path_source ~getenv:(fun _ -> raw) in
      Alcotest.(check (option string)) "home" expected (source "HOME");
      List.iter (fun key ->
          Alcotest.(check (option string)) key raw (source key))
        ["MESH_PORT"; "MESH_CONF_DIR"; "MESH_CACHE_DIR"];
      Alcotest.(check (option string)) "no identity" None (source "MESH_SESSION"))
    [None, None; Some "", Some "/"; Some " ", Some " "; Some "/tmp", Some "/tmp"]

let logout_settings () =
  List.iter (fun (name, key) ->
      Alcotest.(check (option string)) name (read key) (logout_source name))
    ["MESH_PORT", port; "HOME", home; "MESH_CONF_DIR", conf_dir; "MESH_CACHE_DIR", cache_dir];
  Alcotest.(check (option string)) "unrelated" None (logout_source "PATH")

let event_settings () =
  List.iter (fun raw ->
      let getenv = event_source ~getenv:(fun _ -> raw) in
      Alcotest.(check bool) "diagnostics" (raw = Some "1") (read ~getenv event_debug);
      Alcotest.(check (option string)) "untrimmed" raw (read ~getenv session_token);
      Alcotest.(check (option string)) "port" raw (getenv "MESH_PORT");
      Alcotest.(check (option string)) "unrelated" None (getenv "HOME"))
    [None; Some ""; Some "1"; Some " 1"; Some "1 "; Some "0"]

let runtime_paths () =
  List.iter (fun (name, key) ->
      Alcotest.(check (option string)) "runtime source" (read key) (runtime_source name);
      List.iter (fun raw ->
          let getenv requested =
            Alcotest.(check string) "variable" name requested;
            raw
          in
          Alcotest.(check (option string)) "raw path" raw (read ~getenv key))
        [None; Some ""; Some " "; Some "relative"; Some "/tmp"])
    ["MESH_RUNTIME_DIR", runtime_dir; "XDG_RUNTIME_DIR", xdg_runtime_dir];
  Alcotest.(check (option string)) "unrelated" None (runtime_source "PATH")

let stop_grace () =
  List.iter (fun (raw, expected) ->
      let getenv name =
        Alcotest.(check string) "stop setting" "MESH_PTYHOST_AGENT_STOP_GRACE" name;
        raw
      in
      Alcotest.(check (float 0.)) "stop grace" expected (read ~getenv agent_stop_grace))
    [None, 3.; Some "", 3.; Some "0", 0.; Some " 0.5 ", 0.5; Some "3", 3.;
     Some "-1", 3.; Some "3.1", 3.; Some "nan", 3.; Some "inf", 3.]

let pty_settings () =
  List.iter (fun (raw, expected) ->
      let getenv key =
        Alcotest.(check string) "lease key" "MESH_PTYHOST_HUMAN_LEASE_GRACE" key;
        raw
      in
      Alcotest.(check (float 0.)) "lease grace" expected (read ~getenv human_lease_grace))
    [None, 600.; Some "", 600.; Some "nan", 600.; Some "inf", 600.;
     Some "-1", 600.; Some "0", 0.; Some " 0.5 ", 0.5; Some "700", 700.];
  let names = List.map name pty_inherited in
  Alcotest.(check int) "unique keys" 18 (List.length (List.sort_uniq String.compare names));
  Alcotest.(check bool) "no session token" false (List.mem (name session_token) names);
  List.iter (fun key ->
      let getenv key_name =
        Alcotest.(check string) "raw key" (name key) key_name;
        Some ""
      in
      Alcotest.(check (option string)) "keep empty" (Some "") (read ~getenv key))
    (pty_agent_uid :: pty_observe_basename :: pty_inherited)

let history_paths () =
  let value = ref "" in
  let getenv _ = Some !value in
  List.iter (fun key ->
      value := "";
      Alcotest.(check (option string)) "empty" None (history_source ~getenv key);
      value := " relative ";
      Alcotest.(check (option string)) "raw" (Some !value) (history_source ~getenv key))
    ["PI_CODING_AGENT_DIR"; "GEMINI_CLI_HOME"; "COPILOT_HOME"; "VIBE_HOME";
     "OPENCODE_DB"; "XDG_DATA_HOME"; "HOME"; "MESH_HISTORY_CMD"; "MESH_HISTORY_DB_DISABLE"];
  Alcotest.(check (option string)) "scope" None (history_source ~getenv "MESH_SESSION_TOKEN");
  value := "";
  Alcotest.(check (option string)) "empty PATH" (Some "") (read ~getenv path)

let web_workers () =
  let rows = String.split_on_char '\n' (documentation ()) in
  List.iter (fun k ->
      let prefix = "| `" ^ k ^ "` |" in
      Alcotest.(check int) k 1
        (List.length (List.filter (String.starts_with ~prefix) rows)))
    ["MESH_HISTORY_RESUME_GRACE"; "MESH_MESH_PLATFORM_CMD"; "MESH_ARTIFACTS_CMD";
     "MESH_BOARD_MCP_CMD"; "SSL_CERT_FILE"; "SSL_CERT_DIR"; "MESH_BIN_DIR";
     "MESH_OPAM_SWITCH"; "OPAM_SWITCH_PREFIX"; "OPAMROOT"; "HOME"];
  let getenv key = Some (if key = "WL_HOME" then "" else key) in
  let check_env for_work names =
    let expected = List.map (fun k -> k, Option.get (getenv k)) names in
    Alcotest.(check (list (pair string string))) "child environment" expected
      (artifact_env ~getenv ~for_work ())
  in
  check_env true ["HOME"; "WL_HOME"; "MESH_WORK_INSTANCE_REGISTRATION"];
  check_env false ["HOME"; "MESH_NOTES_MCP_URL"; "MESH_NOTES_TOKEN_FILE";
                   "SSL_CERT_FILE"; "SSL_CERT_DIR"];
  Alcotest.(check (list (pair string string))) "absent" []
    (artifact_env ~getenv:(fun _ -> None) ~for_work:true ());
  List.iter (fun k ->
      Alcotest.(check (option string)) "resolver" (getenv k) (executable_source ~getenv k);
      Alcotest.(check (option string)) "resume" (getenv k) (resume_source ~getenv k))
    ["HOME"; "MESH_BIN_DIR"; "MESH_OPAM_SWITCH"; "OPAM_SWITCH_PREFIX"; "OPAMROOT"];
  List.iter (fun k ->
      Alcotest.(check (option string)) "resolver excludes" None (executable_source ~getenv k);
      Alcotest.(check (option string)) "resume only" (getenv k) (resume_source ~getenv k))
    ["WL_HOME"; "PATH"; "MESH_MESH_PLATFORM_CMD"];
  Alcotest.(check (option string)) "no credential" None (resume_source ~getenv "MESH_SESSION_TOKEN");
  List.iter (fun raw ->
      Alcotest.(check (pair (float 0.) (option string))) "resume grace" (grace_of_env raw)
        (read ~getenv:(fun _ -> raw) history_resume_grace))
    [None; Some ""; Some " 2.5 "; Some "0x1"; Some "61"]

let platform_settings () =
  let getenv key = Some key in
  let check source keys =
    List.iter (fun k ->
        Alcotest.(check (option string)) k (Some k) (source k)) keys;
    Alcotest.(check (option string)) "unrelated" None (source "MESH_SESSION_TOKEN")
  in
  check (carry_source ~getenv) ["HOME"; "CODEX_HOME"; "CLAUDE_CONFIG_DIR"];
  check (image_source ~getenv) ["MESH_UPDATE_IMAGE_TEST_HOSTS"; "HOME"; "MESH_CACHE_DIR"];
  check (launch_source ~getenv) ["HOME"; "MESH_BIN_DIR"; "OPAMROOT";
      "MESH_OPAM_SWITCH"; "OPAM_SWITCH_PREFIX"; "MESH_CLAUDE_TUI";
      "MESH_NOTES_ADAPTER"; "MESH_MCP_TRACE_PLUGIN"; "MESH_MCP_TRACE_JOURNAL"];
  let normalize v = Some (String.lowercase_ascii (String.trim v)) in
  List.iter (fun (raw, expected) ->
      let getenv key = if key = "CUSTOM_SWITCH" then raw else None in
      Alcotest.(check bool) "named switch" expected
        (project_hooks_enabled ~getenv ~normalize "CUSTOM_SWITCH"))
    [None, true; Some "", true; Some " Off ", false; Some "0", false;
     Some "false", false; Some "NO", false; Some "other", true]

let lifecycle_settings () =
  let value = ref "" in
  let getenv _ = Some !value in
  let lookup = lifecycle_source ~getenv in
  Alcotest.(check (option string)) "empty work root" (Some "") (lookup "WL_HOME");
  value := "/new";
  List.iter (fun k ->
      Alcotest.(check (option string)) k (Some !value) (lookup k))
    (["WL_HOME"; "MESH_MESH_PLATFORM_CMD"; "MESH_MESH_HISTORY_CMD";
      "CLAUDE_CONFIG_DIR"; "CODEX_HOME"; "MESH_BIN_DIR"; "MESH_OPAM_SWITCH";
      "OPAM_SWITCH_PREFIX"; "OPAMROOT"] @ List.map name pty_inherited);
  List.iter (fun k -> Alcotest.(check (option string)) k None (lookup k))
    ["MESH_SESSION_TOKEN"; "MESH_NOTES_TOKEN_FILE"; "MESH_WORK_INSTANCE_REGISTRATION"]

let front_settings () =
  let value = ref "" in
  let getenv _ = Some !value in
  List.iter (fun (area, names) ->
      let lookup = front_source ~getenv area in
      List.iter (fun key ->
          value := "";
          Alcotest.(check (option string)) key (Some "") (lookup key);
          value := " 0 ";
          Alcotest.(check (option string)) key (Some !value) (lookup key)) names;
      Alcotest.(check (option string)) "unrelated" None (lookup "MESH_SESSION_TOKEN"))
    [Listen, ["MESH_PORT"; "MESH_HOST"; "MESH_TRUST_PROXY"; "MESH_LOCAL_EXTENSION";
              "MESH_ALLOW_NON_LOOPBACK"; "HOME"; "MESH_CONF_DIR"; "XDG_RUNTIME_DIR"; "MESH_RUNTIME_DIR"];
     Listing, ["MESH_TEST_INSTANCE"; "MESH_TEST_TERMINAL_PARENT"; "MESH_CACHE_DIR";
               "MESH_AGY_QUIET_SECONDS"; "MESH_SESSIONS_WAIT"; "MESH_TEST_SESSIONS_COMPLETE";
               "PI_CODING_AGENT_DIR"; "VIBE_HOME"; "XDG_DATA_HOME"];
     Push, ["MESH_PUSH"; "MESH_ANSWER_BUTTONS"];
     Forge, ["MESH_FORGE_WATCH_CONFIG"; "MESH_FORGE_WATCH_AUTO_APPROVE"];
     Dictation, ["MESH_NODE"; "MESH_WHISPER_URL"];
     Work, ["MESH_WORK_READ_TIMEOUT"; "MESH_WORK_READ_CMD"; "MESH_WORK_WRITE_CMD";
            "MESH_PROJECT_ROSTER_CLI"; "MESH_PROJECT_ROSTER_PIPELINE_CLI";
            "MESH_WORK_INSTANCE_REGISTRATION"; "WL_HOME"; "PATH"; "MESH_BIN_DIR"];
     Config, ["MESH_LAUNCH_SETTINGS"; "HOME"];
     Report, ["HOME"; "MESH_HOST"; "CLAUDE_CONFIG_DIR"; "PATH"; "OPAMROOT"];
     Profile, ["MESH_MESH_PROFILE_CMD"; "OPAM_SWITCH_PREFIX"];
     View, ["OPENCODE_DB"; "XDG_DATA_HOME"; "MESH_MESH_PLATFORM_CMD"; "WL_HOME"];
     Flow, ["MESH_MESH_HISTORY_CMD"; "MESH_MESH_PLATFORM_CMD"; "MESH_UPDATE_IMAGE_TEST_HOSTS"; "MESH_CACHE_DIR"];
     Wake, ["MESH_CLAUDE_WAKE_CONFIRM_SECONDS"; "MESH_CODEX_QUEUE_WAKE";
            "MESH_CODEX_QUEUE_MAX_TRACKED"; "MESH_CODEX_QUEUE_TIMEOUT_SECONDS"; "CODEX_HOME"];
     Discovery, ["PI_CODING_AGENT_DIR"; "VIBE_HOME"; "XDG_DATA_HOME"];
     Files, ["PATH"];
     Local_extension, ["HOME"; "MESH_CACHE_DIR"; "MESH_RUNNER_DOCUMENT_CLIENT_ID";
                       "MESH_RUNNER_DOCUMENT_APPROVAL"; "MESH_RUNNER_UPLOAD_APPROVAL"]];
  let absent key = front_source ~getenv:(fun _ -> None) Local_extension key in
  List.iter (fun key -> Alcotest.(check (option string)) key None (absent key))
    ["HOME"; "MESH_CACHE_DIR"; "MESH_RUNNER_DOCUMENT_CLIENT_ID";
     "MESH_RUNNER_DOCUMENT_APPROVAL"; "MESH_RUNNER_UPLOAD_APPROVAL"];
  List.iter (fun (id, valid) ->
      value := id;
      Alcotest.(check (option string)) "local client ID"
        (if valid then Some id else None) (read ~getenv local_client_id))
    ["lx-", false; "lx-a", true; "lx-A_0-", true; "lx-a/", false; "xx-a", false;
     "lx-" ^ String.make 61 'a', true; "lx-" ^ String.make 62 'a', false]

let () =
  Alcotest.run "typed environment"
    ["settings", [Alcotest.test_case "queue" `Quick queue;
                  Alcotest.test_case "lifeline" `Quick lifeline;
                  Alcotest.test_case "worklog" `Quick worklog;
                  Alcotest.test_case "work identity" `Quick work_identity;
                  Alcotest.test_case "tracker scope" `Quick tracker_scope;
                  Alcotest.test_case "data home" `Quick data_home;
                  Alcotest.test_case "trace settings" `Quick trace_settings;
                  Alcotest.test_case "raw paths" `Quick raw_paths;
                  Alcotest.test_case "connectors" `Quick connector_settings;
                  Alcotest.test_case "update settings" `Quick update_settings;
                  Alcotest.test_case "runner settings" `Quick runner_settings;
                  Alcotest.test_case "CLI paths" `Quick cli_paths;
                  Alcotest.test_case "logout" `Quick logout_settings;
                  Alcotest.test_case "event settings" `Quick event_settings;
                  Alcotest.test_case "runtime directories" `Quick runtime_paths;
                  Alcotest.test_case "web front" `Quick front_settings;
                  Alcotest.test_case "lifecycle" `Quick lifecycle_settings;
                  Alcotest.test_case "platform" `Quick platform_settings;
                  Alcotest.test_case "web workers" `Quick web_workers;
                  Alcotest.test_case "history paths" `Quick history_paths;
                  Alcotest.test_case "PTY host" `Quick pty_settings;
                  Alcotest.test_case "agent stop grace" `Quick stop_grace;
                  Alcotest.test_case "observation" `Quick observation]]
