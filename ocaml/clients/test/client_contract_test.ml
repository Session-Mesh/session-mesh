(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Registry = Client_registry
module Signal = Client_signal

let declarations = Registry.declarations Mesh_clients.registry
let names declarations = List.map (fun (module C : Client_intf.CLIENT) -> C.name) declarations
let check_names = Alcotest.(check (list string))
let invalid label f =
  Alcotest.(check bool) label true (try ignore (f ()); false with Invalid_argument _ -> true)

let registry_validation () =
  check_names "all eight clients" [ "claude"; "codex"; "opencode"; "agy"; "copilot"; "gemini"; "pi"; "vibe" ] (names declarations);
  invalid "missing client" (fun () -> Registry.create (List.tl declarations));
  invalid "duplicate client" (fun () -> Registry.create (List.hd declarations :: declarations));
  let module Incomplete = struct include Mesh_clients.Codex let presets = [ "codex" ] end in
  invalid "missing preset" (fun () ->
      Registry.create ((module Incomplete) :: List.filter (fun (module C : Client_intf.CLIENT) -> C.name <> "codex") declarations));
  invalid "required order does not weaken preset checks" (fun () ->
      Registry.create ~required:(List.rev (names declarations))
        ((module Incomplete) :: List.filter (fun (module C : Client_intf.CLIENT) -> C.name <> "codex") declarations));
  let module Unbound = struct include Mesh_clients.Codex let agent = None end in
  invalid "builtin name requires its legacy binding" (fun () -> Registry.create ~required:[] [ (module Unbound) ]);
  let module Unsafe = struct include Mesh_clients.Codex module Terminal = struct include Mesh_clients.Codex.Terminal let typed_notice = true end end in
  invalid "terminal capability cannot contradict signal policy" (fun () -> Registry.create ~required:[] [ (module Unsafe) ]);
  let module Unsafe_idle = struct
    include Mesh_clients.Codex
    module Activity = struct include Mesh_clients.Codex.Activity let idle_refusal = Some "fixture refusal" end
  end in
  invalid "idle eligibility and refusal cannot contradict" (fun () -> Registry.create ~required:[] [ (module Unsafe_idle) ]);
  let module Ambiguous_host = struct
    include Mesh_clients.Codex
    module Host = struct include Mesh_clients.Codex.Host let kernel_names = [ "claude" ] end
  end in
  invalid "kernel process names have one owning declaration" (fun () -> Registry.create
    ((module Ambiguous_host) :: List.filter (fun (module C : Client_intf.CLIENT) -> C.name <> "codex") declarations));
  let module Inconsistent_profile = struct
    include Mesh_clients.Codex
    module Account = struct
      include Mesh_clients.Codex.Account
      let profile_policy = Some { G7b_launch.backend = "codex"; label = "Codex"; mode = Receipt_profile }
    end
  end in
  invalid "profile admission and relaunch protocol must agree" (fun () ->
    Registry.create ~required:[] [ (module Inconsistent_profile) ]);
  Alcotest.(check bool) "unknown client never guessed" true (Registry.named Mesh_clients.registry "not-a-client" = None);
  let module C = (val Registry.preset Mesh_clients.registry Launch_agent.Preset.Codex_yolo) in
  Alcotest.(check string) "yolo is a Codex preset, not a ninth client" "codex" C.name

let hook_table =
  let source name =
    Printf.sprintf {|{"agent":%S,"timeout":{"value":5},"inject":{},"events":[],"subscriptions":{}}|} name
  in
  let text = {|{"consumers":[{"name":"state","program":"mesh-event"},{"name":"project_context","program":"work-read","args":["context"],"switch":"MESH_PROJECT_HOOKS"}],"sources":[|}
             ^ String.concat "," (List.map source (names declarations)) ^ "]}" in
  match Launch_json.decode text with Ok table -> table | Error _ -> assert false

let install = lazy (
  let env = function "MESH_BIN_DIR" -> Some "/nonexistent-client-contract" | _ -> None in
  match Launch_install.load ~env ~source_dir:"/nonexistent-client-contract" ~hooks:hook_table with
  | Ok install -> install
  | Error error -> Alcotest.fail (Launch_install.error_message error))

let client_operations (module C : Client_intf.CLIENT) () =
  Alcotest.(check bool) "managed-launch eligibility belongs to account declaration" (C.name = "codex") C.Account.managed_launch;
  Alcotest.(check bool) "settings support belongs to declaration"
    (List.mem C.name [ "claude"; "codex" ]) C.Settings.available;
  Alcotest.(check (option (list string))) "recognizes own entry" (Some [ "--help" ]) (C.Entry.arguments [ C.name; "--help" ]);
  Alcotest.(check bool) "does not recognize another executable" true (C.Entry.arguments [ "unrelated-cli" ] = None);
  let uuids = ref 0 in
  let argv, conversation = Registry.choose_session Mesh_clients.registry ~known_agent:C.name
    ~new_uuid:(fun () -> incr uuids; "selected-id") [ C.name ] in
  Alcotest.(check int) "only a pinning client requests an ID" (if C.name = "claude" then 1 else 0) !uuids;
  Alcotest.(check bool) "pinned identity is owned by the selected declaration" true
    (if C.name = "claude" then argv = [ C.name; "--session-id"; "selected-id" ]
      && conversation = Some (C.name, "selected-id", "launch:session_id")
     else argv = [ C.name ] && conversation = None);
  List.iter (fun preset ->
      let command = match C.Launch.build (Lazy.force install) ~preset with
        | Ok command -> Client_command.argv command
        | Error _ -> Alcotest.fail "registered preset must build"
      in
      Alcotest.(check string) "launches this client" C.name (List.hd command)) C.presets;
  Alcotest.(check bool) "wrong preset is refused" true
    (match C.Launch.build (Lazy.force install) ~preset:"unrelated-cli" with Error _ -> true | Ok _ -> false);
  let history = C.History.initial () in
  Alcotest.(check string) "history is bound to this client" C.name
    (Yojson.Safe.Util.member "agent" (C.History.export history) |> Yojson.Safe.Util.to_string);
  let fs = Launch_fs.real ~env:(fun _ -> None) in
  let conversation = Option.get (Launch_argv.conversation "3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b") in
  Alcotest.(check bool) "recovery cannot borrow another declaration" true
    (Result.is_error (C.Resume.restore ~install:(Lazy.force install) ~fs ~environ:[] ~home:"/fixture"
      (`Assoc [ "type", `String "not-this-client"; "session_id", `String "other" ]) None));
  (match C.Resume.argv (Lazy.force install) fs [] conversation with
  | Ok command -> Alcotest.(check string) "resume program" C.name (List.hd (Client_command.argv command))
  | Error (Client_intf.Unsupported_resume "pi") when C.name = "pi" -> ()
  | Error _ -> Alcotest.fail "unexpected resume failure");
  ignore (C.Events.state_hooks (Lazy.force install));
  ignore (C.Events.project_hooks (Lazy.force install));
  ignore (C.Events.timeout (Lazy.force install))

let strict_resume_forwarding () =
  let fs = Launch_fs.real ~env:(fun _ -> None) in
  let agent = `Assoc [
    ("type", `String "codex");
    ("session_id", `String "owned-conversation");
    ("argv", `List [ `String "codex"; `String "--future-option" ]);
  ] in
  let result = Mesh_clients.Codex.Resume.restore ~strict:true
      ~install:(Lazy.force install) ~fs ~environ:[] ~home:"/fixture" agent None in
  Alcotest.(check bool) "strict operator restore refuses unknown saved Codex options" true
    (Result.is_error result)

let expected_route = function
  | "claude" -> "claude-socket"
  | "codex" -> "codex-queue"
  | "pi" -> "pi-extension"
  | "opencode" | "gemini" | "vibe" -> "terminal"
  | "agy" | "copilot" -> "unavailable"
  | _ -> Alcotest.fail "unexpected builtin"

let channel_name = function
  | Signal.Claude_socket -> "claude-socket"
  | Codex_queue -> "codex-queue"
  | Pi_extension -> "pi-extension"
  | Client_extension name -> name

let signal_route (module C : Client_intf.CLIENT) () =
  let calls = ref [] in
  let record route request = calls := (route, request) :: !calls in
  let transports : (int, string) Signal.transports = {
    native = (fun channel request -> let route = channel_name channel in record route request; Signal.Submitted route);
    terminal = (fun request -> record "terminal" request; Signal.Submitted "terminal");
  } in
  (match Signal.send C.Signal.policy transports 42 with
  | Signal.Submitted route -> Alcotest.(check string) "declared route" (expected_route C.name) route
  | Signal.Unavailable _ -> Alcotest.(check string) "explicit no-channel" "unavailable" (expected_route C.name)
  | _ -> Alcotest.fail "unexpected signal result");
  Alcotest.(check int) "one route or explicit unavailable" (if expected_route C.name = "unavailable" then 0 else 1) (List.length !calls);
  List.iter (fun (_, request) -> Alcotest.(check int) "typed request preserved" 42 request) !calls

let no_unsafe_fallback () =
  List.iter (fun reply ->
      let typed = ref 0 in
      let transports : (unit, string) Signal.transports = {
        native = (fun _ () -> reply);
        terminal = (fun () -> incr typed; Signal.Submitted "terminal");
      } in
      ignore (Signal.send Mesh_clients.Claude.Signal.policy transports ());
      Alcotest.(check int) "no fallback after a possible or deferred write" 0 !typed)
    [ Signal.Received "receipt"; Submitted "queue"; Deferred "busy"; Uncertain "lost-reply"; Transport_failure ];
  let transports : (unit, string) Signal.transports = {
    native = (fun _ () -> Signal.Unavailable "no-socket");
    terminal = (fun () -> Signal.Submitted "terminal");
  } in
  Alcotest.(check bool) "Claude's definite no-socket fallback" true
    (Signal.send Mesh_clients.Claude.Signal.policy transports () = Signal.Submitted "terminal");
  Alcotest.(check bool) "Codex never silently falls back to typing" true
    (Signal.send Mesh_clients.Codex.Signal.policy transports () = Signal.Unavailable "no-socket")

let process_discovery () =
  let registry = Registry.create (declarations @ [ (module Fixture_client.Client) ]) in
  let process ?(ppid = 1) ?(pgrp = 100) ?(tpgid = 120) pid comm : Mesh_agent_round.process =
    { pid; ppid; sid = 100; pgrp; tpgid; comm; state = 'S'; incarnation = 0L }
  in
  let reads = Hashtbl.create 8 in
  let commands = [ 100, [ "bash" ]; 110, [ "fixture-cli" ];
    120, [ "fixture-cli" ]; 121, [ "codex" ]; 130, [ "unrelated" ] ] in
  let platform = { Mesh_pty_processes.live with command_line = (fun pid ->
    Hashtbl.replace reads pid (1 + Option.value ~default:0 (Hashtbl.find_opt reads pid));
    Ok (List.assoc pid commands)) } in
  let processes = [ process 100 "bash"; process ~ppid:100 110 "node";
    process ~ppid:100 ~pgrp:120 120 "node"; process ~ppid:120 ~pgrp:120 121 "codex";
    process ~ppid:100 130 "unrelated" ] in
  let round = Mesh_agent_round.of_scan platform { processes; skipped = 0 } in
  let classify = Registry.classify registry in
  let frame = Mesh_agent_session.frame ~classify round ~sid:100 in
  Alcotest.(check (option (pair int string))) "custom foreground wins; nested Codex excluded"
    (Some (120, "fixture-cli"))
    (Option.map (fun ((p : Mesh_agent_round.process), kind) -> p.pid, kind) frame.agent);
  List.iter (fun p -> ignore (classify round p)) processes;
  Hashtbl.iter (fun _ count -> Alcotest.(check int) "argv read once per round" 1 count) reads;
  let background = Mesh_agent_round.of_scan platform
    { processes = List.map (fun (p : Mesh_agent_round.process) -> { p with tpgid = 100 }) processes; skipped = 0 } in
  let frame = Mesh_agent_session.frame ~classify background ~sid:100 in
  Alcotest.(check (option int)) "stable lowest PID outside foreground" (Some 110)
    (Option.map (fun ((p : Mesh_agent_round.process), _) -> p.pid) frame.agent);
  let legacy = Mesh_agent_session.frame round ~sid:100 in
  Alcotest.(check (option string)) "legacy default classifier remains available" (Some "codex")
    (Option.map snd legacy.agent);
  let listing = Listing_describe.create_with_registry ~registry ~home:"/fixture"
    ~cache_dir:None ~getenv:(fun _ -> None) ~self_pid:999 in
  let first = Listing_describe.round_of_table listing round in
  let field key view =
    Listing_describe.describe listing view ~account:`Null ~pid:100 |> Yojson.Safe.Util.member "agent"
    |> Yojson.Safe.Util.member key in
  Alcotest.(check bool) "listing invokes custom private observation" true
    (field "fixture_home" first = `String "/fixture" && field "pid" first = `Int 120
     && field "foreground" first = `Bool true);
  let second = Listing_describe.round_of_table listing round in
  Alcotest.(check bool) "round views retain their own generation" true
    (field "fixture_generation" first = `Int 1 && field "fixture_generation" second = `Int 2);
  Listing_describe.finish listing

let history_identity_policy () =
  let registry = Registry.create (declarations @ [ (module Fixture_client.Client) ]) in
  let row ?sid pid = `Assoc [ "id", `String (string_of_int pid); "cwd", `String "/fixture";
    "agent", `Assoc ([ "type", `String "fixture-cli"; "pid", `Int pid; "started", `Float 100. ] @
      Option.to_list (Option.map (fun sid -> "session_id", `String sid) sid)) ] in
  let calls = ref 0 in
  let newest ~kind ~cwd ~since ~exclude =
    incr calls;
    Alcotest.(check string) "extension kind" "fixture-cli" kind;
    Alcotest.(check string) "extension cwd" "/fixture" cwd;
    Alcotest.(check (float 0.)) "existing two-second history tolerance" 98. since;
    Alcotest.(check (list string)) "already held conversation excluded" [ "held-conversation" ] exclude;
    Some "new-conversation"
  in
  let rows = Listing_routes.apply_history_identity ~registry newest
    [ row ~sid:"held-conversation" 1; row 2 ] in
  let agent = Yojson.Safe.Util.member "agent" (List.nth rows 1) in
  Alcotest.(check bool) "registered extension gets history identity" true
    (Yojson.Safe.Util.member "session_id" agent = `String "new-conversation");
  Alcotest.(check int) "one lookup for one unbound process" 1 !calls;
  ignore (Listing_routes.apply_history_identity ~registry newest [ row 2; row 3 ]);
  Alcotest.(check int) "ambiguous group never looks up history" 1 !calls

let activity_policy () =
  let registry = Registry.create (declarations @ [ (module Fixture_client.Client) ]) in
  let idle kind status updated =
    Idle_watch.looks_idle_with_registry ~registry ~now:100.
      { agent_pid = Idle_watch.Pid.of_int 7; kind = Idle_watch.Agent_kind.of_string kind; status; updated }
  in
  Alcotest.(check bool) "extension policy without enum change" true
    (idle "fixture-cli" (Some "fixture-rest") None);
  Alcotest.(check bool) "extension does not inherit builtin idle status" false
    (idle "fixture-cli" (Some "idle") None);
  Alcotest.(check bool) "Codex strict ninety second boundary" false
    (idle "codex" None (Some 10.));
  Alcotest.(check bool) "Codex older activity is idle" true
    (idle "codex" None (Some 9.));
  Alcotest.(check bool) "OpenCode busy remains busy despite old activity" false
    (idle "opencode" (Some "busy") (Some 9.));
  Alcotest.(check bool) "Claude waiting remains idle without timestamp" true
    (idle "claude" (Some "waiting") None);
  Alcotest.(check (list string)) "resource observation stays explicitly approved"
    [ "claude"; "codex" ] Listing_observability.recognized_agents;
  Alcotest.(check bool) "unknown client never eligible" false
    (idle "absent-client" (Some "idle") (Some 9.))

let ninth_client () =
  let registry = Registry.create (declarations @ [ (module Fixture_client.Client) ]) in
  let declaration = Option.get (Registry.named registry "fixture-cli") in
  let module C = (val declaration) in
  Alcotest.(check bool) "new client needs no legacy enum member" true (C.agent = None);
  Alcotest.(check bool) "custom conversation ID is accepted through registry" true
    (Registry.conversation_id_valid registry ~known_agent:C.name "owned-conversation");
  Alcotest.(check bool) "custom ID is not guessed for another client" false
    (Registry.conversation_id_valid registry ~known_agent:"codex" "owned-conversation");
  let module No_proc = struct
    let euid () = Alcotest.fail "fixture account must not use a builtin process reader"
    let stat _ = Error Account_context.Not_found
    let read _ ~max:_ = Error Account_context.Not_found
    let list_dir _ = Error Account_context.Not_found
  end in
  let account_runtime : Client_account.runtime = {
    proc = (module No_proc); platform = "unknown"; process_env = []; conf_dir = "/fixture";
    profile = (fun ~account:_ ~agent:_ ~revision:_ -> Alcotest.fail "fixture owns target construction");
    bind_process = (fun ~source:_ _ -> Alcotest.fail "fixture owns source observation");
    query_process = (fun ~request:_ _ -> Alcotest.fail "fixture must not query builtin account helper");
    blocking_bool = (fun ~label:_ f -> f ());
  } in
  let target = C.Account.target account_runtime ~account:`Null ~revision:`Null ~configuration_only:false |> Result.get_ok in
  let source = C.Account.observe_source account_runtime ~account:`Null ~revision:`Null
    ~configuration_only:false ~observed:`Null ~source:None |> Result.get_ok in
  Alcotest.(check bool) "extension retains its own target and source types" true
    (C.Account.target_json target = `String "fixture-target" && C.Account.source_json source = `Int 71);
  let command = match C.Launch.build (Lazy.force install) ~preset:"fixture-cli" with
    | Ok command -> Client_command.argv command | Error _ -> Alcotest.fail "new client launch"
  in
  check_names "new client own launch implementation" [ "fixture-cli"; "start" ] command;
  check_names "extension owns account-aware recovery" [ "fixture-cli"; "restore"; "/fixture"; "owned" ]
    (Result.get_ok (C.Resume.restore ~install:(Lazy.force install) ~fs:(Launch_fs.real ~env:(fun _ -> None))
      ~environ:[] ~home:"/fixture" (`Assoc [ "session_id", `String "owned" ]) None));
  let context = Result.get_ok (C.Conversation.context ~home:"/fixture" ~environ:[] `Null) in
  Alcotest.(check bool) "extension owns private conversation context" true
    (C.Conversation.exists context ~sid:"owned-conversation");
  let environment home : Client_intf.environment = { home; cache_dir = None; getenv = (fun _ -> None) } in
  let first = Registry.instantiate declaration (environment "/first") in
  let second = Registry.instantiate declaration (environment "/second") in
  let round = Mesh_agent_round.of_scan Mesh_pty_processes.live { processes = []; skipped = 0 } in
  let view1 = Registry.view first round and view2 = Registry.view second round in
  ignore (Registry.view first round);
  let fields1 = Registry.describe view1 ~pid:71 and fields2 = Registry.describe view2 ~pid:72 in
  Alcotest.(check bool) "first existential keeps own state and view" true
    (List.assoc "fixture_home" fields1 = `String "/first" && List.assoc "fixture_generation" fields1 = `Int 1);
  Alcotest.(check bool) "second existential cannot borrow first state" true
    (List.assoc "fixture_home" fields2 = `String "/second" && List.assoc "pid" fields2 = `Int 72);
  let history = C.History.initial () in
  C.History.feed_line history `Null;
  Alcotest.(check bool) "history retains client's own private type" true
    (C.History.export history = `Assoc [ ("fixture_lines", `Int 1) ]);
  let transport : (string, int) Signal.transports = {
    native = (fun channel request ->
      Alcotest.(check bool) "new endpoint without a central dispatch branch" true (channel = Client_extension "fixture-cli");
      Alcotest.(check string) "new request type" "owned-signal" request;
      Signal.Received 17);
    terminal = (fun _ -> Alcotest.fail "new native client must not type");
  } in
  Alcotest.(check bool) "signal policy preserves caller's receipt type" true (Signal.send C.Signal.policy transport "owned-signal" = Signal.Received 17)

let signal_instances () =
  let directory = Filename.temp_file "mesh-client-signals-" "" in
  Sys.remove directory;
  Unix.mkdir directory 0o700;
  Fun.protect ~finally:(fun () ->
    Array.iter (fun name -> Unix.unlink (Filename.concat directory name)) (Sys.readdir directory);
    Unix.rmdir directory) @@ fun () ->
  let fail_transport _ = Alcotest.fail "fixture must own its signal implementation" in
  let claude = Claude_poster.create {
    directory; confirm_seconds = 20.; clock = (fun () -> 1000.);
    send = (fun ~path:_ _ -> fail_transport ());
  } in
  let codex = Codex_wake.create {
    conf_dir = directory; getenv = (fun _ -> Some "0");
    host_list = (fun () -> fail_transport ()); blocking = (fun f -> f ());
    account_home = (fun _ -> Ok None); log = ignore;
  } in
  let runtime = Client_delivery.create_runtime
      ~environment:{ home = directory; cache_dir = None; getenv = (fun _ -> None) }
      ~host:fail_transport ~now:(fun () -> 1000.)
      ~still_idle:(fun ~name:_ ~generation:_ -> fail_transport ())
      ~condition:{ await = (fun () -> fail_transport ()); broadcast = (fun () -> ()) }
      ~changed:(fun () -> ()) ~claude ~codex () in
  let registry = Registry.create (declarations @ [ (module Fixture_client.Client) ]) in
  let first = Registry.signals registry runtime and second = Registry.signals registry runtime in
  let request agent = {
    Mesh_agent_wake.name = Option.get (Mesh_mail_ids.Name.of_string "session");
    created = Option.get (Mesh_mail_ids.Stamp.of_float 123.); agent;
    notification_id = Option.get (Mesh_mail_ids.Hex32.of_string "0123456789abcdef0123456789abcdef");
    count = 1; through_seq = 1; extras = [];
  } in
  let check instances count =
    match Registry.signal_call instances ~name:"fixture-cli" (Send (request "fixture-cli")) with
    | Some { delivery = Signal.Received { ok = true; accepted = true; reason }; _ } ->
        Alcotest.(check (option string)) "private client state retained"
          (Some (Printf.sprintf "%s:%d" directory count)) reason
    | _ -> Alcotest.fail "registry must call the extension signal implementation"
  in
  check first 1;
  Alcotest.(check bool) "reject another client's request before touching state" true
    (Registry.signal_call first ~name:"fixture-cli" (Send (request "pi")) = None);
  Alcotest.(check bool) "unknown backend is explicit" true
    (Registry.signal_call first ~name:"unknown-client" (Send (request "unknown-client")) = None);
  check first 2;
  check second 1

let preparation_world () =
  let memory = Mem_sys.create () in
  List.iter (Mem_sys.add_dir memory) [ "/conf"; "/work"; "/run/session-mesh" ];
  let process_env = [ "HOME", "/home/u"; "PATH", "/usr/bin:/bin"; "DROP_ME", "ambient" ] in
  let path value = Option.get (Lh_types.Abs_path.of_string value) in
  let helpers : Lh_types.config = {
    install = Lazy.force install; conf_dir = path "/conf";
    port = Option.get (Lh_types.Port.of_int 4242); source_dir = path "/source";
    pty_socket = path "/run/session-mesh/ptyhost.sock"; linux = true;
    process_env = Lh_types.Env.of_list process_env; sys = Mem_sys.sys memory;
  } in
  let runtime : Client_preparation.runtime = {
    helpers; clean_env = [ "HOME", "/home/u"; "PATH", "/usr/bin:/bin" ];
    home = "/home/u"; resource = (function "pi-extension" -> Some "/source/pi_mesh_wake.mjs" | _ -> None);
    helper = None;
  } in
  memory, runtime

let preparation_request ?profile command : Client_preparation.request =
  { command; cwd = "/work"; profile; fresh = false; require_lock = false }

let clear_client_endpoint () =
  let directory = Filename.temp_file ~temp_dir:"/tmp" "client-clear-" "" in
  Sys.remove directory;
  Unix.mkdir directory 0o700;
  Fun.protect ~finally:(fun () ->
    Array.iter (fun name -> Unix.unlink (Filename.concat directory name)) (Sys.readdir directory);
    Unix.rmdir directory) @@ fun () ->
  let _, runtime = preparation_world () in
  let runtime = { runtime with resource = (fun key ->
    if key = "claude-wake-directory" then Some directory else runtime.resource key) } in
  let instances = Registry.preparations Mesh_clients.registry runtime in
  let cleanup client nonce = Option.iter (fun operation -> operation ())
    (Registry.session_cleanup instances client ~nonce) in
  let nonce = String.make 32 'a' in
  let path = Filename.concat directory (Mesh_claude_wake.socket_name
      (Option.get (Mesh_wake_types.Nonce.of_string nonce))) in
  let socket = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Fun.protect ~finally:(fun () -> Unix.close socket) (fun () -> Unix.bind socket (Unix.ADDR_UNIX path));
  cleanup "claude" (String.make 32 'b');
  cleanup "claude" "invalid";
  Alcotest.(check bool) "identity cleanup schedules no operation" true
    (Registry.session_cleanup instances "pi" ~nonce = None);
  Alcotest.(check bool) "other nonce or client cannot clear endpoint" true (Sys.file_exists path);
  let pending = Registry.session_cleanup instances "claude" ~nonce in
  Alcotest.(check bool) "cleanup creation does not touch the endpoint" true (Sys.file_exists path);
  Option.iter (fun operation -> operation ()) pending;
  Alcotest.(check bool) "registered Claude clears its own socket" false (Sys.file_exists path);
  Out_channel.with_open_bin path (fun channel -> output_string channel "regular file");
  cleanup "claude" nonce;
  Alcotest.(check bool) "regular file remains protected" true (Sys.file_exists path)

let preparation_runner registry runtime name =
  let instances = Registry.preparations registry runtime in
  match Registry.preparation instances name with
  | Some runner -> runner
  | None -> Alcotest.fail "registered preparation missing"

let preparation_extension () =
  let _, runtime = preparation_world () in
  let registry = Registry.create (declarations @ [ (module Fixture_client.Client) ]) in
  let instances = Registry.preparations registry runtime in
  let native = Result.get_ok ((Option.get (Registry.resume_runtime instances "fixture-cli")) []) in
  Alcotest.(check string) "extension retains its private resume runtime" "/home/u:resume"
    (Result.get_ok (Registry.resume_command native ~command:"resume" ~session_dir:None));
  let run = preparation_runner registry runtime "fixture-cli" in
  match run (preparation_request "fixture-cli --start") with
  | Error _ -> Alcotest.fail "extension preparation failed"
  | Ok prepared ->
      Alcotest.(check string) "extension owns preparation" "fixture-wrapper fixture-cli --start" prepared.command;
      Alcotest.(check (option string)) "extension owns notice" (Some "fixture-prepared") (Option.join prepared.notice)

let activation_declarations () =
  let _, runtime = preparation_world () in
  let instances = Registry.preparations Mesh_clients.registry runtime in
  let request : Client_preparation.activation_request = {
    command = "owned-command"; nonce = String.make 32 'a'; cwd = "/work"; account_env = [];
  } in
  List.iter (fun (module C : Client_intf.CLIENT) ->
    let activate = Option.get (Registry.activation instances C.name) in
    match C.name, activate request with
    | "claude", Client_preparation.Optional _ -> ()
    | ("codex" | "pi" | "opencode" | "gemini" | "copilot" | "agy" | "vibe"), Keep_command -> ()
    | _ -> Alcotest.fail "unexpected activation policy") declarations;
  let instances = Registry.preparations
    (Registry.create (declarations @ [ (module Fixture_client.Client) ])) runtime in
  match (Option.get (Registry.activation instances "fixture-cli")) request with
  | Required operation ->
      Alcotest.(check bool) "extension owns its activation without a common branch" true
        (operation () = Ok "fixture-activation owned-command")
  | Keep_command | Optional _ -> Alcotest.fail "extension activation was not retained"

let preparation_refusal () =
  let _, runtime = preparation_world () in
  let run = preparation_runner Mesh_clients.registry runtime "copilot" in
  match run (preparation_request "gh copilot") with
  | Error (G7b_error.Http { status = Bad_request; text = Some "Non-canonical Copilot command"; _ }) -> ()
  | Error _ | Ok _ -> Alcotest.fail "canonical command refusal was lost"

let preparation_gemini_class () =
  let memory, runtime = preparation_world () in
  Mem_sys.add_dir ~mode:0o500 memory "/conf/gemini-home";
  let run = preparation_runner Mesh_clients.registry runtime "gemini" in
  match run (preparation_request "gemini") with
  | Error (G7b_error.Http { status = Service_unavailable; cls = Gemini_settings_refused; _ }) -> ()
  | Error _ | Ok _ -> Alcotest.fail "batch restore must retain Gemini's refusal class"

let preparation_profile () =
  let memory, runtime = preparation_world () in
  let runtime = { runtime with helpers = { runtime.helpers with
      process_env = Lh_types.Env.of_list [ "HOME", "/ambient/home"; "PATH", "/ambient/bin" ] } } in
  Mem_sys.add_file ~mode:0o755 memory "/usr/bin/opencode" "";
  memory.programs <- [ "opencode", (fun _ env _ ->
    Alcotest.(check (option string)) "selected home reaches executable probe" (Some "/profiles/selected") (List.assoc_opt "HOME" env);
    Ok "2.0.0") ];
  let profile : Client_preparation.profile = {
    environment = { env = [ "HOME", "/profiles/selected" ]; unset = [ "PATH" ] };
    id = "selected"; revision = String.make 64 'a'; history = None;
  } in
  let run = preparation_runner Mesh_clients.registry runtime "opencode" in
  (match run (preparation_request ~profile "opencode") with
  | Error (G7b_error.Http { status = Conflict; text = Some "OpenCode profile locking is unavailable"; _ }) -> ()
  | Error _ | Ok _ -> Alcotest.fail "selected profile must still refuse missing locking support");
  Alcotest.(check bool) "unset PATH enables default executable search" true (memory.runs <> [])

let preparation_codex_trust () =
  let memory, runtime = preparation_world () in
  Mem_sys.add_file ~mode:0o755 memory "/usr/bin/codex" "";
  let version = ref "codex-cli 0.175.0" in
  memory.programs <- [ "codex", (fun args env cwd ->
    check_names "only a version probe" [ "--version" ] args;
    Alcotest.(check (list (pair string string))) "trust probe uses clean environment"
      (List.sort compare runtime.clean_env) (List.sort compare env);
    Alcotest.(check string) "trust probe working directory" "/" cwd;
    Ok !version) ];
  let run = preparation_runner Mesh_clients.registry runtime "codex" in
  let command = "codex " ^ Launch_effects.hook_trust_flag ^ " resume example" in
  let words () = match run (preparation_request command) with
    | Ok prepared -> (match Launch_shlex.split prepared.command with Ok words -> words | Error _ -> Alcotest.fail "invalid launch")
    | Error _ -> Alcotest.fail "Codex preparation failed" in
  check_names "verified executable retains hook-trust flag"
    [ "/usr/bin/codex"; Launch_effects.hook_trust_flag; "resume"; "example" ] (words ());
  version := "unrelated-cli 0.175.0";
  check_names "unverified executable loses hook-trust flag" [ "codex"; "resume"; "example" ] (words ())

let preparation_pi_profile () =
  let root = Filename.temp_file "mesh-client-pi-" "" in
  Sys.remove root;
  Unix.mkdir root 0o700;
  let selected = Filename.concat root "selected" in
  Unix.mkdir selected 0o700;
  let transcript = Filename.concat selected "session.jsonl" in
  let outside = Filename.concat root "outside.jsonl" in
  let escaped = Filename.concat selected "escaped.jsonl" in
  let duplicate = Filename.concat selected "duplicate.jsonl" in
  let sid = "3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b" in
  let write path = Out_channel.with_open_bin path (fun channel ->
    output_string channel (Printf.sprintf {|{"type":"session","version":3,"id":%S,"cwd":"/work"}
|} sid)) in
  Fun.protect ~finally:(fun () ->
    List.iter (fun file -> try Sys.remove file with Sys_error _ -> ()) [ transcript; outside; escaped; duplicate ];
    Unix.rmdir selected; Unix.rmdir root) @@ fun () ->
  write transcript; write outside;
  let memory, runtime = preparation_world () in
  Mem_sys.add_file ~mode:0o755 memory "/profiles/selected/.local/bin/pi" "";
  Mem_sys.add_file ~mode:0o755 memory (Launch_install.board runtime.helpers.install) "";
  memory.names <- [ "a"; "b"; "c"; "d"; "e" ];
  memory.programs <- [ "pi", (fun _ env _ ->
    Alcotest.(check (option string)) "Pi selected home" (Some "/profiles/selected") (List.assoc_opt "HOME" env);
    Alcotest.(check (option string)) "Pi selected configuration" (Some "/profiles/pi-config")
      (List.assoc_opt "PI_CODING_AGENT_DIR" env);
    Ok "1.3.0") ];
  let profile : Client_preparation.profile = {
    environment = { env = [ "HOME", "/profiles/selected"; "PI_CODING_AGENT_DIR", "/profiles/pi-config" ]; unset = [] };
    id = "selected"; revision = String.make 64 'a'; history = Some selected;
  } in
  let run = preparation_runner Mesh_clients.registry runtime "pi" in
  let instances = Registry.preparations Mesh_clients.registry runtime in
  let native = Result.get_ok ((Option.get (Registry.resume_runtime instances "pi")) profile.environment.env) in
  let unused_names = memory.names in
  let native_command = Registry.resume_command native
      ~command:(Launch_shlex.join [ "pi"; "--session"; transcript ]) ~session_dir:(Some selected) in
  Alcotest.(check bool) "native resume uses prepared runtime" true (Result.is_ok native_command);
  check_names "native resume creates no second overlay" unused_names memory.names;
  Alcotest.(check bool) "native resume still confines transcripts" true
    (match Registry.resume_command native ~command:(Launch_shlex.join [ "pi"; "--session"; outside ])
        ~session_dir:(Some selected) with
     | Error (G7b_error.Http { status = Conflict; _ }) -> true | _ -> false);
  let prepare path = run (preparation_request ~profile (Launch_shlex.join [ "pi"; "--session"; path ])) in
  (match prepare transcript with
  | Ok _ -> () | Error _ -> Alcotest.fail "valid selected transcript refused");
  let refused label path = match prepare path with
    | Error (G7b_error.Http { status = Conflict; _ }) -> ()
    | Error _ | Ok _ -> Alcotest.fail label in
  refused "outside transcript accepted" outside;
  Unix.symlink outside escaped;
  refused "symlink escape accepted" escaped;
  write duplicate;
  refused "ambiguous duplicate accepted" transcript

let preparation_cache_isolation () =
  let memory, runtime = preparation_world () in
  Mem_sys.add_file ~mode:0o755 memory "/usr/bin/opencode" "";
  memory.programs <- [ "opencode", (fun _ _ _ -> Ok "1.0.0") ];
  let first = preparation_runner Mesh_clients.registry runtime "opencode" in
  let second = preparation_runner Mesh_clients.registry runtime "opencode" in
  let run f = match f (preparation_request "opencode") with
    | Ok _ -> () | Error _ -> Alcotest.fail "OpenCode preparation failed" in
  run first;
  let probes = List.length memory.runs in
  run first;
  Alcotest.(check int) "one instance reuses private version cache" probes (List.length memory.runs);
  run second;
  Alcotest.(check bool) "another instance owns a separate cache" true (List.length memory.runs > probes)

let preparation_vibe_metadata () =
  let memory, runtime = preparation_world () in
  memory.tokens <- [ "0123456789abcdef01234567" ];
  let run = preparation_runner Mesh_clients.registry runtime "vibe" in
  match run (preparation_request "vibe") with
  | Ok { hooks = Some { id = None }; _ } -> ()
  | Error _ | Ok _ -> Alcotest.fail "prepared Vibe with no installed hook must retain its metadata"

let executable_probes () =
  let memory, runtime = preparation_world () in
  let executable = "/selected/bin/opencode" in
  let environ = [ "HOME", "/selected/home"; "PATH", "/selected/bin"; "PRIVATE_KEY", "not-for-probes" ] in
  let version = ref "opencode 2.4.2" in
  Mem_sys.add_file ~mode:0o755 memory executable "binary";
  memory.programs <- [ "opencode", (fun args env cwd ->
    check_names "version by direct argv" [ "--version" ] args;
    Alcotest.(check string) "fixed probe cwd" "/" cwd;
    Alcotest.(check (list (pair string string))) "only selected safe environment"
      [ "PATH", "/selected/bin"; "HOME", "/selected/home"; "OPENCODE_DISABLE_AUTOUPDATE", "1" ] env;
    Ok !version) ];
  let owner () = Registry.preparations Mesh_clients.registry runtime in
  let first = owner () and second = owner () in
  let operations owner = Option.get (Registry.executable owner "opencode") in
  let resolve owner = Result.get_ok ((operations owner).resolved ~environ) in
  let found = resolve first in
  Alcotest.(check (option string)) "selected executable" (Some executable) found.executable;
  Alcotest.(check (option string)) "supported major" (Some "2") found.major_decimal;
  Alcotest.(check (option string)) "full cached version" (Some "2.4.2")
    (Result.get_ok ((operations first).version ~executable ~environ));
  Alcotest.(check int) "resolve and version share one owner cache" 1 (List.length memory.runs);
  ignore (resolve second);
  Alcotest.(check int) "owners have independent probe caches" 2 (List.length memory.runs);
  Mem_sys.add_file ~mode:0o755 memory executable "new-binary";
  version := "opencode 2.4.3";
  Alcotest.(check (option string)) "changed executable is probed again" (Some "2.4.3")
    (Result.get_ok ((operations first).version ~executable ~environ));
  Alcotest.(check int) "identity change invalidates cache" 3 (List.length memory.runs);
  let unsupported = Option.get (Registry.executable first "pi") in
  Alcotest.(check bool) "unqualified inspection is explicit" true
    (unsupported.resolved ~environ = Error Client_executable.Unsupported_executable_inspection)

let executable_edges () =
  let memory, runtime = preparation_world () in
  let environ = [ "HOME", "/selected/home"; "PATH", "/selected/bin" ] in
  let inspect () = Option.get (Registry.executable (Registry.preparations Mesh_clients.registry runtime) "opencode") in
  let missing = Result.get_ok ((inspect ()).resolved ~environ) in
  Alcotest.(check bool) "missing executable remains absent" true
    (missing.executable = None && missing.major_decimal = None);
  Mem_sys.add_file ~mode:0o755 memory "/selected/bin/opencode" "binary";
  List.iter (fun (text, expected) ->
    memory.programs <- [ "opencode", (fun _ _ _ -> Ok text) ];
    let result = Result.get_ok ((inspect ()).resolved ~environ) in
    Alcotest.(check (option string)) "major is retained without narrowing" expected result.major_decimal)
    [ "opencode 1.2.3", Some "1";
      "opencode 2.4.2", Some "2";
      "opencode 17.0.0", Some "17";
      "opencode 123456789012345678901234567890.0.0", Some "123456789012345678901234567890";
      "not a version", None ]

let launch_catalogue () =
  let registry = Registry.create (declarations @ [ (module Fixture_client.Client) ]) in
  let catalogue = Client_catalogue.create ~registry ~enabled:[ "fixture-cli"; "codex" ]
    ~commands:[ "codex", [ "/configured/codex"; "" ]; "fixture-cli", [ "fixture-cli"; "start" ];
      "claude", [ "claude" ] ] in
  check_names "configuration order is retained" [ "codex"; "fixture-cli" ] (Client_catalogue.presets catalogue);
  Alcotest.(check (option string)) "open preset resolves through the registry" (Some "fixture-cli")
    (Client_catalogue.agent_type catalogue "fixture-cli");
  Alcotest.(check bool) "configuration command and empty arguments are preserved" true
    (Client_catalogue.effective_launch catalogue "codex" [ "--model"; "selected" ] =
      Ok [ "/configured/codex"; ""; "--model"; "selected" ]);
  Alcotest.(check bool) "new preset needs no legacy enumeration" true
    (Client_catalogue.effective_launch catalogue "fixture-cli" [ "--work" ] = Ok [ "fixture-cli"; "start"; "--work" ]);
  Alcotest.(check (option string)) "disabled presets are not offered" None (Client_catalogue.command catalogue "claude");
  Alcotest.(check bool) "disabled launch retains the old missing-preset failure" true
    (Client_catalogue.effective_launch catalogue "claude" [] = Error (G7b_error.Crash "KeyError: claude"));
  Alcotest.(check bool) "unsafe options still refuse before execution" true
    (Result.is_error (Client_catalogue.effective_launch catalogue "codex" [ "--dangerously-bypass-approvals-and-sandbox" ]));
  check_names "resume availability includes the registered extension" [ "codex"; "fixture-cli" ] (Client_catalogue.resumable catalogue);
  invalid "unknown configured preset" (fun () ->
    Client_catalogue.create ~registry ~enabled:[ "unknown" ] ~commands:[ "unknown", [ "unknown" ] ]);
  invalid "empty configured executable" (fun () ->
    Client_catalogue.create ~registry ~enabled:[ "codex" ] ~commands:[ "codex", [ "" ] ]);
  let extension = Registry.create ~required:[] [ (module Fixture_client.Client) ] in
  let module Configuration = Launch_settings.With_catalogue (struct
    let presets = Registry.declarations extension
      |> List.concat_map (fun (module C : Client_intf.CLIENT) -> C.presets)
  end) in
  let _, runtime = preparation_world () in
  let commands = Client_catalogue.default_commands ~registry:extension ~install:runtime.helpers.install |> Result.get_ok in
  let home = Sys.getcwd () in
  let configuration = Configuration.parse ~home (Launch_json.Object [
    "v", Launch_json.Int 1; "workspace_roots", Launch_json.List [ Launch_json.String home ];
    "enabled_agents", Launch_json.List [ Launch_json.String "fixture-cli" ] ]) |> Result.get_ok in
  let configured = Client_catalogue.create ~registry:extension
    ~enabled:(Configuration.enabled_agents configuration) ~commands in
  Alcotest.(check bool) "registered defaults and stored configuration select the same extension" true
    (Client_catalogue.effective_launch configured "fixture-cli" [ "--work" ] = Ok [ "fixture-cli"; "start"; "--work" ]);
  check_names "extension options are not filtered through the legacy enum" [ "--work" ]
    (Client_catalogue.saved_options [ "fixture-cli", [ "--work" ] ] "fixture-cli")

let host_policy () =
  let registry = Registry.create (declarations @ [ (module Fixture_client.Client) ]) in
  let policy = Registry.host registry in
  let forbidden () = Alcotest.fail "a recognized kernel name must not read argv" in
  List.iter (fun (module C : Client_intf.CLIENT) ->
    Alcotest.(check bool) "registered host client" true (policy.known C.name);
    Alcotest.(check bool) "known process identity does not require argv" true
      (policy.matches ~requested:C.name ~comm:C.name ~argv:forbidden);
    let other = if C.name = "codex" then "claude" else "codex" in
    Alcotest.(check bool) "another known kernel name cannot be overridden by argv" false
      (policy.matches ~requested:C.name ~comm:other ~argv:forbidden);
    let reads = ref 0 in
    Alcotest.(check bool) "unknown kernel name uses this client's argv matcher" true
      (policy.matches ~requested:C.name ~comm:"MainThread" ~argv:(fun () -> incr reads; Some [ C.name ]));
    Alcotest.(check int) "argv read once" 1 !reads;
    Alcotest.(check bool) "unavailable argv refuses" false
      (policy.matches ~requested:C.name ~comm:"MainThread" ~argv:(fun () -> None));
    Alcotest.(check bool) "stop identity policy follows the declaration" C.Host.stop_requires_identity
      (policy.stop_requires_identity C.name);
    Alcotest.(check bool) "idle-input eligibility follows the declaration" C.Host.idle_input
      (policy.idle_input C.name)) (Registry.declarations registry);
  Alcotest.(check bool) "unknown client cannot select a process" false
    (policy.matches ~requested:"unregistered" ~comm:"MainThread" ~argv:forbidden);
  let node requested argv = policy.matches ~requested ~comm:"node" ~argv:(fun () -> Some argv) in
  Alcotest.(check bool) "Gemini's script remains recognized" true (node "gemini" [ "/usr/bin/node"; "/pkg/gemini.js" ]);
  Alcotest.(check bool) "a script mentioning Gemini is insufficient" false (node "gemini" [ "node"; "/pkg/not-gemini.js" ]);
  Alcotest.(check bool) "Vibe's terminal binary belongs to Vibe" true
    (policy.matches ~requested:"vibe" ~comm:"vibe-rs" ~argv:forbidden);
  Alcotest.(check bool) "Pi retains bound-stop requirement" true (policy.stop_requires_identity "pi");
  Alcotest.(check bool) "Pi remains excluded from idle raw input" false (policy.idle_input "pi")

let presentation_catalogue () =
  let open Yojson.Safe.Util in
  let catalogue = Registry.client_capabilities Mesh_clients.registry in
  Alcotest.(check int) "wire version" 1 (catalogue |> member "version" |> to_int);
  let rows = catalogue |> member "clients" |> to_list in
  let expected = [
    "claude", "observable", "ordinary", None;
    "codex", "observable", "line-feed", Some "raw-scrollback-on";
    "opencode", "observable", "ordinary", Some "fullscreen-mouse";
    "agy", "unavailable", "ordinary", Some "fullscreen-mouse";
    "copilot", "unavailable", "ordinary", Some "fullscreen-mouse";
    "gemini", "unavailable", "ordinary", None;
    "pi", "unreliable", "ordinary", Some "fullscreen-mouse";
    "vibe", "unavailable", "ordinary", None ] in
  Alcotest.(check int) "eight policies" 8 (List.length rows);
  List.iter2 (fun (name, idle, newline, recovery) row ->
    Alcotest.(check string) "name" name (row |> member "name" |> to_string);
    Alcotest.(check bool) "exact builtin owner mailbox offer"
      (List.mem name ["claude"; "codex"; "pi"])
      (row |> member "mailbox" |> member "owner_panel" |> to_bool);
    Alcotest.(check string) "idle from Activity" idle (row |> member "activity" |> member "idle_support" |> to_string);
    Alcotest.(check string) "newline" newline (row |> member "terminal" |> member "newline" |> to_string);
    let actual = row |> member "terminal" |> member "scroll_recovery" in
    Alcotest.(check (option string)) "operation vocabulary" recovery
      (match actual with `Null -> None | _ -> actual |> member "operation" |> to_string_option)) expected rows;
  let module Pure = struct
    include Fixture_client.Client
    module Observation = struct include Fixture_client.Client.Observation let create _ = failwith "observation initialized" end
    module Signal = struct include Fixture_client.Client.Signal let create _ = failwith "signal initialized" end
    module History = struct include Fixture_client.Client.History let initial () = failwith "history initialized" end
  end in
  let registry = Registry.create ~required:[] [ (module Pure) ] in
  let projected = Registry.client_capabilities registry in
  let row = projected |> member "clients" |> to_list |> List.hd in
Alcotest.(check string) "independent unsupported History is projected" "unavailable"
  (row |> member "history" |> member "support" |> to_string);
Alcotest.(check bool) "pure projection carries typed manual argv" true
  ((row |> member "history" |> member "manual_resume") <> `Null);
  Alcotest.(check string) "independent extension" "fixture-cli" (row |> member "name" |> to_string);
  Alcotest.(check string) "extension policy differs from builtin" "fixture.menu"
    (row |> member "terminal" |> member "scroll_recovery" |> member "text" |> member "menu" |> to_string);
  Alcotest.(check bool) "independent mailbox offer defaults false" false
    (row |> member "mailbox" |> member "owner_panel" |> to_bool);
  let module Offered = struct
    include Pure
    module Entry = struct include Pure.Entry let owner_mailbox = true end
  end in
  let offered = Registry.client_capabilities (Registry.create ~required:[] [(module Offered)])
    |> member "clients" |> to_list |> List.hd in
  Alcotest.(check bool) "independent mailbox offer can be declared" true
    (offered |> member "mailbox" |> member "owner_panel" |> to_bool);
  let module Constructor = struct include Pure let name = "constructor" let presets = [ "constructor" ] end in
  ignore (Registry.client_capabilities (Registry.create ~required:[] [ (module Constructor) ]));
  List.iter (fun bad ->
    let module Invalid = struct
      include Fixture_client.Client
      module Terminal = struct
        include Fixture_client.Client.Terminal
        let scroll_recovery = Client_intf.Fullscreen_mouse { menu = bad; mobile = "fixture.mobile";
          replaced = "fixture.replaced"; restored = "fixture.restored" }
      end
    end in
    invalid "invalid metadata rejected" (fun () -> Registry.create ~required:[] [ (module Invalid) ]))
    [ ""; "unsafe key"; String.make 129 'x'; "fixture" ^ String.make 1 (Char.chr 0) ^ "key" ];
  let describer = Listing_describe.create_with_registry ~registry:(Registry.create ~required:[] [ (module Fixture_client.Client) ])
    ~home:"/fixture" ~cache_dir:None ~getenv:(fun _ -> None) ~self_pid:0 in
  Alcotest.(check string) "discovery catalogue uses its own registry" (Yojson.Safe.to_string projected)
    (Yojson.Safe.to_string (Listing_describe.client_capabilities describer))

let account_presentation () =
  let open Yojson.Safe.Util in
  let profile mode backend label = `Assoc ["mode", `String mode; "backend", `String backend; "label", `String label] in
  let expected = [
    "claude", ["claude"], profile "configuration" "claude" "Claude", false;
    "codex", ["codex"; "codex-yolo"], profile "configuration" "codex" "Codex", true;
    "opencode", ["opencode"], profile "receipt" "opencode-v2" "OpenCode", false;
    "agy", ["agy"], `Null, false; "copilot", ["copilot"], `Null, false;
    "gemini", ["gemini"], `Null, false;
    "pi", ["pi"], profile "prepared" "pi" "Pi", false;
    "vibe", ["vibe"], `Null, false ] in
  let rows = Registry.client_capabilities Mesh_clients.registry |> member "clients" |> to_list in
  List.iter2 (fun (name, presets, policy, managed) row ->
    Alcotest.(check string) "account declaration owner" name (row |> member "name" |> to_string);
    check_names "all existing launch presets" presets (row |> member "presets" |> to_list |> List.map to_string);
    Alcotest.(check string) "only public profile facts" (Yojson.Safe.to_string policy)
      (row |> member "account" |> member "profile_policy" |> Yojson.Safe.to_string);
    Alcotest.(check bool) "declared managed launch" managed (row |> member "account" |> member "managed_launch" |> to_bool)) expected rows;
  (* This independent CLIENT owns its policy, without a legacy backend enum. *)
  let project mode native_protocol =
    let module Custom = struct
      include Fixture_client.Client
      let presets = ["fixture-cli"; "fixture-alternate"]
      module Launch = struct
        include Fixture_client.Client.Launch
        let policy = { Fixture_client.Client.Launch.policy with native_protocol }
      end
      module Account = struct
        include Fixture_client.Client.Account
        let profile_policy = Some { G7b_launch.backend = "fixture-backend"; label = "Fixture account"; mode }
        let managed_launch = true
        let managed_reference ~preset:_ _ = failwith "presentation must not probe a reference"
        let default_launch_context ~environ:_ = failwith "presentation must not read account context"
      end
      module Observation = struct include Fixture_client.Client.Observation let create _ = failwith "observation initialized" end
      module Signal = struct include Fixture_client.Client.Signal let create _ = failwith "signal initialized" end
    end in
    Registry.client_capabilities (Registry.create ~required:[] [(module Custom)])
      |> member "clients" |> to_list |> List.hd
  in
  List.iter (fun (mode, protocol, text) ->
    let row = project mode protocol in
    check_names "extension presets are not builtin aliases" ["fixture-cli"; "fixture-alternate"]
      (row |> member "presets" |> to_list |> List.map to_string);
    Alcotest.(check string) "independent profile facts exclude internal mode parameters"
      (Yojson.Safe.to_string (profile text "fixture-backend" "Fixture account"))
      (row |> member "account" |> member "profile_policy" |> Yojson.Safe.to_string))
    [ G7b_launch.Configuration_profile { folder_key = "private-folder"; environment_key = "PRIVATE_ENV" }, G7b_launch.Direct, "configuration";
      G7b_launch.Prepared_profile { relaunch_capability = "private-capability" }, G7b_launch.Prepared_resume, "prepared";
      G7b_launch.Receipt_profile, G7b_launch.Receipt_report, "receipt" ];
  let registry = Registry.create ~required:[] [(module Fixture_client.Client)] in
  let empty = Registry.client_capabilities registry |> member "clients" |> to_list |> List.hd in
  Alcotest.(check bool) "extension without account policy remains explicit null" true
    ((empty |> member "account" |> member "profile_policy") = `Null);
  let describer = Listing_describe.create_with_registry ~registry ~home:"/fixture"
    ~cache_dir:None ~getenv:(fun _ -> None) ~self_pid:0 in
  Alcotest.(check bool) "provenance uses the actual custom describer registry" true
    (Listing_describe.known_client describer "fixture-cli");
  Alcotest.(check bool) "global builtin is absent from custom discovery registry" false
    (Listing_describe.known_client describer "codex");
  Alcotest.(check bool) "preset ownership is not a client name" false
    (Registry.known Mesh_clients.registry "codex-yolo");
  let org : Organize_core.meta = { label = `Null; folder = `Null; rank = None } in
  let pending kind =
    Listing_rows.member_row ~known_client:(Listing_describe.known_client describer)
      ~known_notice:(Listing_describe.known_notice describer)
      ~known:[] ~org:["pending", org]
      (Listing_rows.no_accounts ~native_profile_mode:(fun () -> false))
      (`Assoc ["name", `String "pending"; "created", `Int 1;
        "meta", `Assoc ["known_agent", kind]]) in
  let row = pending (`String "fixture-cli") in
  Alcotest.(check bool) "custom pending provenance survives" true (member "known_agent" row = `String "fixture-cli");
  Alcotest.(check bool) "provenance never synthesizes observed agent" true (member "agent" row = `Null);
  List.iter (fun kind -> Alcotest.(check bool) "unregistered pending provenance is absent" true
    (member "known_agent" (pending kind) = `Null)) [`String "codex"; `String "unknown"; `Null; `Int 3]

let observation_notices () =
  let open Yojson.Safe.Util in
  let encoded notices = `Assoc ["notices", `List (List.map (fun (code, key) ->
    `Assoc ["code", `String code; "message_key", `String key]) notices)] in
  let builtin = ["opencode-unsupported", "list.opencodeUnsupportedNotice";
    "opencode-unreadable", "list.opencodeUnreadableNotice"] in
  let rows = Registry.client_capabilities Mesh_clients.registry |> member "clients" |> to_list in
  List.iter2 (fun (module C : Client_intf.CLIENT) row ->
    let expected = if C.name = "opencode" then builtin else [] in
    Alcotest.(check (list (pair string string))) "explicit builtin notice ownership" expected C.Observation.notices;
    Alcotest.(check string) "complete observation descriptor"
      (Yojson.Safe.to_string (encoded expected)) (row |> member "observation" |> Yojson.Safe.to_string)) declarations rows;
  List.iter (fun (code, key) -> Alcotest.(check (option string)) "builtin message key unchanged"
    (Some key) (Registry.notice_message Mesh_clients.registry ~code)) builtin;
  let initialized = ref 0 in
  let module Pure = struct
    include Fixture_client.Client
    module Observation = struct
      include Fixture_client.Client.Observation
      let create _ = incr initialized; failwith "notice validation initialized observation"
    end
    module Signal = struct include Fixture_client.Client.Signal let create _ = incr initialized; failwith "notice validation initialized signal" end
  end in
  let registry = Registry.create ~required:[] [(module Pure)] in
  let code = "fixture-observation-unavailable" and key = "fixture.observationUnavailable" in
  Alcotest.(check (option string)) "independent client's own notice" (Some key) (Registry.notice_message registry ~code);
  Alcotest.(check (option string)) "custom registry never falls back to builtin notices" None
    (Registry.notice_message registry ~code:"opencode-unsupported");
  let projected = Registry.client_capabilities registry |> member "clients" |> to_list |> List.hd in
  Alcotest.(check string) "independent notice projected without runtime state"
    (Yojson.Safe.to_string (encoded [code, key])) (projected |> member "observation" |> Yojson.Safe.to_string);
  let with_notices declared_notices =
    let module Custom = struct
      include Pure
      module Observation = struct include Pure.Observation let notices = declared_notices end
    end in
    Registry.create ~required:[] [(module Custom)]
  in
  List.iter (fun invalid_code ->
    Alcotest.check_raises "invalid code rejected at registration"
      (Invalid_argument "Client_registry: invalid observation notice")
      (fun () -> ignore (with_notices [invalid_code, key])))
    [""; "0notice"; "Notice"; "notice_key"; "notice key"; "<notice>";
      String.make 65 'x'; "notice\000key"; "notice\255"];
  List.iter (fun invalid_key ->
    Alcotest.check_raises "invalid message key rejected at registration"
      (Invalid_argument "Client_registry: invalid observation notice")
      (fun () -> ignore (with_notices [code, invalid_key])))
    [""; "notice key"; "<notice>"; String.make 129 'x'; "notice\000key"; "notice\255"];
  Alcotest.check_raises "duplicate code within one owner rejected"
    (Invalid_argument "Client_registry: duplicate observation notice")
    (fun () -> ignore (with_notices [code, key; code, "fixture.otherMessage"]));
  let module Other = struct
    include Pure
    let name = "other-fixture"
    let presets = [name]
    module Host = struct include Pure.Host let kernel_names = [name] end
  end in
  Alcotest.check_raises "duplicate code across distinct owners rejected"
    (Invalid_argument "Client_registry: duplicate observation notice")
    (fun () -> ignore (Registry.create ~required:[] [(module Pure); (module Other)]));
  let boundary = with_notices [String.make 64 'x', String.make 128 'K'; "constructor", key; "other-notice", key] in
  Alcotest.(check (option string)) "valid boundary lengths remain accepted" (Some (String.make 128 'K'))
    (Registry.notice_message boundary ~code:(String.make 64 'x'));
  Alcotest.(check (option string)) "valid code is not banned for prototype spelling" (Some key)
    (Registry.notice_message boundary ~code:"constructor");
  Alcotest.(check int) "validation and projection initialize no runtime" 0 !initialized;
  let describer = Listing_describe.create_with_registry
    ~registry:(Registry.create ~required:[] [(module Fixture_client.Client)])
    ~home:"/fixture" ~cache_dir:None ~getenv:(fun _ -> None) ~self_pid:0 in
  let known_notice = Listing_describe.known_notice describer in
  let raw notice = `Assoc ["name", `String "startup"; "created", `Int 1;
    "meta", `Assoc ["notice", notice]] in
  let provisional = `Assoc ["agent", `Assoc ["type", `String "fixture-cli"; "foreground", `Bool true]] in
  let org : Organize_core.meta = { label = `Null; folder = `Null; rank = None } in
  let pending notice = Listing_rows.member_row
    ~known_client:(Listing_describe.known_client describer) ~known_notice
    ~known:[(("startup", `Int 1), provisional)] ~org:["startup", org]
    (Listing_rows.no_accounts ~native_profile_mode:(fun () -> false)) (raw notice) in
  let startup = pending (`String code) in
  Alcotest.(check bool) "owned startup notice needs no discovered identity or provenance" true
    (member "notice" startup = `String code && member "known_agent" startup = `Null);
  Alcotest.(check bool) "owned notice removes untrustworthy provisional observation" true
    (member "agent" startup = `Null);
  List.iter (fun notice ->
    Alcotest.(check bool) "unknown or malformed notice is not admitted" true
      (Listing_rows.session_notice ~known_notice (raw notice) = `Null);
    Alcotest.(check bool) "unowned notice cannot suppress an existing provisional observation" true
      (member "agent" (pending notice) <> `Null))
    [`String "opencode-unsupported"; `String "unknown"; `Null; `Int 1; `List []; `Assoc []]

let history_declarations () =
  let open Client_intf in
  let sid = "owned conversation's id" in
  let expected = [
    "claude", [ "claude"; "--resume"; sid ];
    "codex", [ "codex"; "resume"; sid ];
    "opencode", [ "opencode"; "--session"; sid ];
    "agy", [ "agy"; "--conversation"; sid ];
    "copilot", [ "copilot"; "--resume=" ^ sid ];
    "gemini", [ "gemini"; "--resume"; sid ];
    "pi", [ "pi"; "--session"; sid ];
    "vibe", [ "vibe"; "--resume"; sid ] ] in
  List.iter (fun (name, argv) ->
    Alcotest.(check bool) "all eight existing History capabilities remain Supported" true
      (Registry.history_capability Mesh_clients.registry ~name = Some Mesh_agentcap.Supported);
    let rendered = Registry.manual_resume_argv Mesh_clients.registry ~name ~sid
      |> Option.get |> Client_command.argv in
    Alcotest.(check (list string)) (name ^ " exact manual argv") argv rendered;
    Alcotest.(check (list string)) (name ^ " safely quoted copy command") argv
      (Launch_shlex.split (Launch_shlex.join rendered) |> Result.get_ok)) expected;
  Alcotest.(check bool) "manual template is not runtime Pi authorization" true
    (match Mesh_clients.Pi.Resume.argv (let _, r = preparation_world () in r.helpers.install)
       Launch_fs.(real ~env:(fun _ -> None)) [] (Launch_argv.conversation "owned-conversation" |> Option.get) with
     | Error (Unsupported_resume _) -> true | _ -> false);
  let registry = Registry.create ~required:[] [ (module Fixture_client.Client) ] in
  Alcotest.(check bool) "required History operations do not imply support" true
    (Registry.history_capability registry ~name:"fixture-cli" = Some Mesh_agentcap.Unavailable);
  let module Supported = struct
    include Fixture_client.Client
    module Entry = struct
      include Fixture_client.Client.Entry
      let capability = function Mesh_agentcap.History -> Mesh_agentcap.Supported | feature -> Fixture_client.Client.Entry.capability feature
    end
  end in
  let positive = Registry.create ~required:[] [ (module Supported) ] in
  Alcotest.(check bool) "independent extension owns its History capability" true
    (Registry.history_capability positive ~name:"fixture-cli" = Some Mesh_agentcap.Supported);
  Alcotest.(check (list string)) "independent display argv" [ "fixture-cli"; "resume"; sid ]
    (Registry.manual_resume_argv positive ~name:"fixture-cli" ~sid |> Option.get |> Client_command.argv);
  Alcotest.(check bool) "unknown declaration is not supported" true
    (Registry.history_capability positive ~name:"unregistered" = None);
  Alcotest.(check bool) "unknown declaration has no copy command" true
    (Registry.manual_resume_argv positive ~name:"unregistered" ~sid = None);
  Alcotest.(check bool) "NUL cannot enter a typed display command" true
    (Registry.manual_resume_argv positive ~name:"fixture-cli" ~sid:(String.make 1 (Char.chr 0)) = None);
  List.iter (fun template ->
    let module Invalid = struct
      include Fixture_client.Client
      module Resume = struct include Fixture_client.Client.Resume let manual_resume = Some template end
    end in
    invalid "invalid manual template refused at registration" (fun () -> Registry.create ~required:[] [ (module Invalid) ]))
    [ []; [ Conversation ]; [ Literal ""; Conversation ]; [ Literal "fixture-cli" ];
      [ Literal "fixture-cli"; Conversation; Conversation ];
      [ Literal "fixture-cli"; Prefixed_conversation "" ];
      [ Literal "fixture-cli"; Literal (String.make 4097 'x'); Conversation ];
      [ Literal "fixture-cli"; Prefixed_conversation (String.make 1 (Char.chr 0)) ];
      [ Literal "fixture-cli"; Literal (String.make 1 (Char.chr 255)); Conversation ];
      Literal "fixture-cli" :: Conversation :: List.init 63 (fun _ -> Literal "x") ];
  let module No_manual = struct
    include Supported
    module Resume = struct include Fixture_client.Client.Resume let manual_resume = None end
  end in
  let no_manual = Registry.create ~required:[] [ (module No_manual) ] in
  Alcotest.(check bool) "History support and manual copy template remain distinct" true
    (Registry.history_capability no_manual ~name:"fixture-cli" = Some Mesh_agentcap.Supported
     && Registry.manual_resume_argv no_manual ~name:"fixture-cli" ~sid = None);
  Alcotest.(check bool) "unsupported manual copy projects null without disabling History" true
    (let open Yojson.Safe.Util in
     (Registry.client_capabilities no_manual |> member "clients" |> to_list |> List.hd
       |> member "history" |> member "manual_resume") = `Null);
  let module Maximal = struct
    include Fixture_client.Client
    module Resume = struct
      include Fixture_client.Client.Resume
      let manual_resume = Some (Literal "fixture-cli" :: Conversation :: List.init 62 (fun _ -> Literal "x"))
    end
  end in
  let maximal = Registry.create ~required:[] [ (module Maximal) ] in
  Alcotest.(check int) "64 argument boundary remains usable" 64
    (Registry.manual_resume_argv maximal ~name:"fixture-cli" ~sid |> Option.get |> Client_command.argv |> List.length)


let () = Alcotest.run "client declarations" [
  ("executable", [ "private cache and selected environment", `Quick, executable_probes;
    "missing and nonstandard versions", `Quick, executable_edges ]);
  ("preparation", [
    "registered endpoint cleanup", `Quick, clear_client_endpoint;
    "extension owns operation", `Quick, preparation_extension;
    "declared activation and extension", `Quick, activation_declarations;
    "canonical refusal", `Quick, preparation_refusal;
    "Gemini restore refusal class", `Quick, preparation_gemini_class;
    "selected profile environment", `Quick, preparation_profile;
    "Codex executable trust", `Quick, preparation_codex_trust;
    "Pi selected profile and transcript confinement", `Quick, preparation_pi_profile;
    "private runtime caches", `Quick, preparation_cache_isolation;
    "Vibe metadata without hooks", `Quick, preparation_vibe_metadata;
  ]);
  ("registry", [ "owned observation notices and startup admission", `Quick, observation_notices; "account presentation and actual provenance registry", `Quick, account_presentation; "history declarations and display templates", `Quick, history_declarations; "presentation catalogue", `Quick, presentation_catalogue; "complete declarations", `Quick, registry_validation; "registered process discovery", `Quick, process_discovery;
    "open launch catalogue", `Quick, launch_catalogue;
    "host identity and capability policy", `Quick, host_policy;
    "registered activity policy", `Quick, activity_policy;
    "registered history identity policy", `Quick, history_identity_policy;
    "ninth independent client", `Quick, ninth_client;
    "extension signal state and routing", `Quick, signal_instances ]);
  ("resume", [ "strict policy reaches registered Codex restore", `Quick, strict_resume_forwarding ]);
  ("operations", List.map (fun ((module C : Client_intf.CLIENT) as declaration) -> C.name, `Quick, client_operations declaration) declarations);
  ("signal", ("no unsafe native fallback", `Quick, no_unsafe_fallback) ::
      List.map (fun ((module C : Client_intf.CLIENT) as declaration) -> C.name, `Quick, signal_route declaration) declarations);
]
