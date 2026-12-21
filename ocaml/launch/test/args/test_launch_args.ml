(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Fixed vectors of the resume and launch builders, taken from the Python
   tests (tests/test_resumeargs*.py, tests/test_launchplan.py) and from what
   resumeargs.py prints. The large differential comparison with the Python
   modules is tests/launch-args-parity.test.ts. *)

module J = Launch_json

let sid = "3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b"
let words = Alcotest.(list string)

(* A temporary installation: helper directory with the board bridge and the
   project reader, and the rows of agent-hooks.json the builders read. *)
let hooks =
  match
    J.decode
      {|{"consumers": [{"name": "state", "program": "mesh-event"},
          {"name": "project_context", "program": "work-read", "args": ["context", "--format"], "switch": "MESH_PROJECT_HOOKS"}],
         "sources": [
          {"agent": "claude", "timeout": {"value": 5}, "inject": {"session_start": "claude"},
           "events": [{"event": "session_start", "native": "SessionStart"}, {"event": "turn_end", "native": "Stop"}],
           "subscriptions": {"state": ["turn_end"], "project_context": ["session_start"]}},
          {"agent": "codex", "timeout": {"value": 5}, "inject": {"session_start": "codex"},
           "events": [{"event": "session_start", "native": "SessionStart"}],
           "subscriptions": {"project_context": ["session_start"]}},
          {"agent": "gemini", "timeout": null, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "agy", "timeout": null, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "copilot", "timeout": null, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "vibe", "timeout": null, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "opencode", "timeout": null, "inject": {}, "events": [], "subscriptions": {}},
          {"agent": "pi", "timeout": null, "inject": {}, "events": [], "subscriptions": {}}]}|}
  with
  | Ok v -> v
  | Error _ -> assert false

let temp_dir () =
  let d =
    Filename.concat
      (Filename.get_temp_dir_name ())
      (Printf.sprintf "launch-args-%d-%d" (Unix.getpid ()) (Random.bits ()))
  in
  Unix.mkdir d 0o700;
  at_exit (fun () ->
      ignore (Sys.command (Filename.quote_command "rm" [ "-rf"; d ])));
  d

let install ~bin ~executables =
  List.iter
    (fun name ->
      let path = Filename.concat bin name in
      let oc = open_out path in
      output_string oc "#!/bin/sh\n";
      close_out oc;
      Unix.chmod path 0o755)
    executables;
  let env = function "MESH_BIN_DIR" -> Some bin | _ -> None in
  match Launch_install.load ~env ~source_dir:"/nonexistent" ~hooks with
  | Ok i -> i
  | Error _ -> assert false

let bare_install = lazy (install ~bin:(temp_dir ()) ~executables:[])
let fs = Launch_fs.real ~env:(fun _ -> None)
let conv = Option.get (Launch_argv.conversation sid)

let resume kind argv =
  match
    Launch_resume.resume_argv (Lazy.force bare_install) fs kind argv conv
  with
  | Ok a -> Ok (Launch_resume.Arg.render a)
  | Error e -> Error (Launch_resume.message e)

let codex_tail =
  [
    "--no-alt-screen";
    "-c";
    "tui.raw_output_mode=false";
  ]

let test_strict_resume () =
  let strict argv =
    Launch_resume.resume_argv ~strict:true (Lazy.force bare_install) fs Codex argv conv
  in
  List.iter
    (fun argv ->
      match strict argv with
      | Error (Launch_resume.Refused (Launch_grammar.Strict Launch_grammar.Unknown_launcher)) -> ()
      | _ -> Alcotest.fail "strict resume must refuse an unknown launcher")
    [ []; [ "unknown-wrapper"; "--model"; "o3" ] ];
  (match strict [ "codex"; "--future-option" ] with
  | Error (Launch_resume.Refused (Launch_grammar.Strict Launch_grammar.Unknown_option)) -> ()
  | _ -> Alcotest.fail "strict resume must refuse an unknown option");
  (match Launch_resume.resume_argv ~strict:true (Lazy.force bare_install) fs Claude
     [ "claude"; "--prompt-suggestions"; "off" ] conv with
  | Error (Launch_resume.Refused (Launch_grammar.Strict (Launch_grammar.Dropped_setting "--prompt-suggestions"))) -> ()
  | _ -> Alcotest.fail "strict resume must refuse a setting it cannot preserve");
  match strict [ "codex"; "--model"; "o3" ] with
  | Ok args ->
      Alcotest.(check words) "model preserved"
        ([ "codex"; "resume"; sid; "--model"; "o3" ] @ codex_tail)
        (Launch_resume.Arg.render args)
  | Error error -> Alcotest.fail (Launch_resume.message error)

let test_codex_bypass () =
  Alcotest.(check words)
    "never added, a recorded copy is removed"
    ([ "-m"; "o3" ] @ codex_tail)
    (Launch_resume.Arg.render
       (Launch_resume.codex_args
          [ "-m"; "o3"; "--dangerously-bypass-hook-trust" ]));
  (* the word is filtered wherever it is, as Python filters words *)
  Alcotest.(check words)
    "a value is filtered too" ([ "-m" ] @ codex_tail)
    (Launch_resume.Arg.render
       (Launch_resume.codex_args [ "-m"; "--dangerously-bypass-hook-trust" ]));
  Alcotest.(check words)
    "raw output item replaced"
    ([ "--yolo" ] @ codex_tail)
    (Launch_resume.Arg.render
       (Launch_resume.codex_args [ "--yolo"; "-c"; "tui.raw_output_mode=true" ]))

let test_resume () =
  let ok = Alcotest.(check (result words string)) in
  ok "prompt dropped"
    (Ok ([ "codex"; "resume"; sid; "--yolo" ] @ codex_tail))
    (resume Codex [ "codex"; "--yolo"; "refactor X" ]);
  ok "exec refused"
    (Error
       "the session was started with codex exec, which is not interactive: \
        resume refused")
    (resume Codex [ "codex"; "exec"; "x" ]);
  ok "unknown option before a restriction"
    (Error
       "the saved command has an option Mesh cannot read (--frobnicate) and \
        names --policy: resume refused rather than restarted without --policy")
    (resume Gemini [ "gemini"; "--frobnicate"; "--policy"; "/p" ]);
  ok "gemini keeps restrictions"
    (Ok [ "gemini"; "--resume"; sid; "--sandbox"; "--policy"; "/a"; "/b" ])
    (resume Gemini
       [ "gemini"; "--sandbox"; "--policy"; "/a"; "/b"; "-p"; "hi" ]);
  ok "opencode --auto false kept"
    (Ok [ "opencode"; "--session"; sid; "--auto"; "false" ])
    (resume Opencode [ "opencode"; "--auto"; "false" ]);
  ok "agy single dash"
    (Ok [ "agy"; "--conversation"; sid; "--sandbox"; "--mode=plan" ])
    (resume Agy [ "agy"; "-sandbox"; "-mode=plan" ]);
  ok "vibe hooks dir dropped"
    (Ok [ "vibe"; "--resume"; sid; "--add-dir"; "/w" ])
    (resume Vibe
       [ "vibe"; "--add-dir"; "/c/mesh-vibe-hooks/l1"; "--add-dir"; "/w" ]);
  ok "vibe -cp is a prompt"
    (Error
       "the session was started with vibe --prompt, which is not interactive: \
        resume refused")
    (resume Vibe [ "vibe"; "-cp"; "x" ]);
  ok "copilot"
    (Ok [ "copilot"; "--resume=" ^ sid; "--deny-tool"; "shell" ])
    (resume Copilot [ "copilot"; "--deny-tool"; "shell" ]);
  ok "unparsable shell"
    (Error
       "the saved command is a shell string Mesh cannot parse: resume refused")
    (resume Claude [ "bash"; "-c"; "claude 'open" ]);
  ok "shell string scanned"
    (Error
       "the saved command has a launcher Mesh cannot read and names \
        --permission-mode: resume refused rather than restarted without \
        --permission-mode")
    (resume Claude [ "bash"; "-lc"; "exec claude --permission-mode plan" ])

let test_claude_settings () =
  let install = Lazy.force bare_install in
  let helper = Launch_install.event_helper install in
  let claude args =
    Result.map Launch_resume.Arg.render
      (Launch_resume.claude_args install fs args)
    |> Result.map_error Launch_resume.message
  in
  Alcotest.(check (result words string))
    "inline hooks"
    (Ok
       [
         "--model";
         "opus";
         "--settings";
         Printf.sprintf
           {|{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"%s claude","timeout":5}]}]},"tui":"fullscreen"}|}
           helper;
       ])
    (claude [ "--model"; "opus" ]);
  (* MESH_CLAUDE_TUI=default keeps Claude's classic renderer; any other value
     is the fullscreen default; a tui key of the user's own is never touched. *)
  let with_tui value =
    let env = function
      | "MESH_BIN_DIR" -> Some (temp_dir ())
      | "MESH_CLAUDE_TUI" -> value
      | _ -> None
    in
    match Launch_install.load ~env ~source_dir:"/nonexistent" ~hooks with
    | Ok i -> i
    | Error _ -> assert false
  in
  let settings_of install args =
    match Launch_resume.claude_args install fs args with
    | Ok args -> (
        match List.rev (Launch_resume.Arg.render args) with
        | json :: _ -> json
        | [] -> "")
    | Error _ -> ""
  in
  let has json needle =
    let n = String.length needle and l = String.length json in
    let rec go i = i + n <= l && (String.sub json i n = needle || go (i + 1)) in
    go 0
  in
  let tui_of install =
    let json = settings_of install [] in
    if has json {|"tui":"default"|} then "default"
    else if has json {|"tui":"fullscreen"|} then "fullscreen"
    else "none"
  in
  Alcotest.(check string) "unset" "fullscreen" (tui_of (with_tui None));
  Alcotest.(check string) "default" "default" (tui_of (with_tui (Some "default")));
  Alcotest.(check string) "other value" "fullscreen" (tui_of (with_tui (Some "Default")));
  let own = settings_of install [ "--settings"; {|{"tui":"x"}|} ] in
  Alcotest.(check bool) "own tui kept" true (has own {|"tui":"x"|});
  Alcotest.(check bool) "no second tui" false (has own {|"tui":"fullscreen"|});
  Alcotest.(check (result words string))
    "two --settings: untouched"
    (Ok [ "--settings"; "{}"; "--settings"; "{}" ])
    (claude [ "--settings"; "{}"; "--settings"; "{}" ]);
  (* A value Python's json.loads reads and the strict decoder refuses: Python
     merges it (and may keep another installation's helper); the port refuses
     rather than keep the words. *)
  List.iter
    (fun value ->
      Alcotest.(check bool)
        ("refused: " ^ value) true
        (Result.is_error (claude [ "--model"; "opus"; "--settings"; value ])))
    [
      {|{"a":1,"a":2}|};
      {|{"n":4611686018427387904}|};
      {|{"n":1e400}|};
      {|{"n":NaN}|};
      {| {"n":-Infinity}|};
      {|{"s":"\ud800"}|};
    ];
  (* Text Python cannot read either: no Mesh hook, the words untouched. This
     holds when a value the strict decoder refuses comes before the syntax
     error: Python's json.loads raises at the syntax error all the same. *)
  List.iter
    (fun value ->
      Alcotest.(check (result words string))
        ("not JSON: untouched: " ^ value)
        (Ok [ "--settings"; value ])
        (claude [ "--settings"; value ]))
    [
      "{bad";
      {|{"a":1,"a"}|};
      {|{"a":1,"a":2 x}|};
      {|{"n":NaN,}|};
      {|{"n":1e400 1}|};
      {|{"n":4611686018427387904|};
      {|{"s":"\ud800"]|};
      {|{"s":"\ud800A",|};
    ]

(* Copilot's board configuration: a value Python's json.loads reads as Mesh's
   own (and removes, resuming as [copilot --resume=<id>]) but the strict
   decoder refuses is a refused resume, never kept as the user's. *)
let test_copilot_strict () =
  let board json = [ "copilot"; "--additional-mcp-config"; json ] in
  List.iter
    (fun argv ->
      Alcotest.(check bool)
        ("refused: " ^ String.concat " " argv)
        true
        (Result.is_error (resume Copilot argv)))
    [
      board
        {|{"mcpServers":{"mesh-board":{"command":"/a/bin/mesh-board-mcp"},"mesh-board":{"command":"/other/bin/mesh-board-mcp","env":{"MESH_PORT":"9999"}}}}|};
      [
        "copilot";
        {|--additional-mcp-config={"mcpServers":{"mesh-work":{"command":"/a/bin/work-mcp","n":4611686018427387904}}}|};
      ];
      board {| {"mcpServers":{"mesh-board":{"t":NaN}}}|};
      board {|{"mcpServers":{"mesh-board":{"t":-Infinity}}}|};
      board {|{"mcpServers":{"mesh-board":{"s":"\ud800"}}}|};
    ];
  let ok = Alcotest.(check (result words string)) in
  ok "board configuration removed"
    (Ok [ "copilot"; "--resume=" ^ sid ])
    (resume Copilot
       (board
          {|{"mcpServers":{"mesh-board":{"command":"/a/bin/mesh-board-mcp"}}}|}));
  ok "file reference kept"
    (Ok
       [
         "copilot"; "--resume=" ^ sid; "--additional-mcp-config"; "@/w/mcp.json";
       ])
    (resume Copilot (board "@/w/mcp.json"));
  List.iter
    (fun value ->
      ok
        ("not JSON: kept: " ^ value)
        (Ok [ "copilot"; "--resume=" ^ sid; "--additional-mcp-config"; value ])
        (resume Copilot (board value)))
    [
      "{bad";
      {|{"mcpServers":{"mesh-board":{"t":NaN}}} x|};
      {|{"mcpServers":{"mesh-board":{},"mesh-board":{}}|};
    ]

(* agentmcp.py: an absolute MESH_OPAM_SWITCH is Path.resolve()d, a symbolic
   link followed before the [..] after it; whether a helper is installed is
   checked at each build, not once at load. *)
(* A long saved command is read in linear time: 50,000 flags took tens of
   seconds when each option copied the rest of argv. *)
let test_long_argv () =
  let n = 50_000 in
  let start = Unix.gettimeofday () in
  let result = resume Claude ("claude" :: List.init n (fun _ -> "--verbose")) in
  let elapsed = Unix.gettimeofday () -. start in
  Alcotest.(check (result int string))
    "every flag kept" (Ok n)
    (Result.map
       (fun w -> List.length (List.filter (( = ) "--verbose") w))
       result);
  if elapsed > 5. then Alcotest.failf "%.1fs for %d words" elapsed n

let test_install () =
  let t = Unix.realpath (temp_dir ()) in
  let mkdir p = Unix.mkdir p 0o700 in
  List.iter mkdir
    [
      t ^ "/opt";
      t ^ "/opt/switches";
      t ^ "/opt/switches/current";
      t ^ "/opt/switches/bin";
      t ^ "/bin";
    ];
  Unix.symlink (t ^ "/opt/switches/current") (t ^ "/alias");
  let executable path =
    let oc = open_out path in
    output_string oc "#!/bin/sh\n";
    close_out oc;
    Unix.chmod path 0o755
  in
  executable (t ^ "/opt/switches/bin/mesh-board-mcp");
  let load env =
    match Launch_install.load ~env ~source_dir:"/nonexistent" ~hooks with
    | Ok i -> i
    | Error e -> Alcotest.fail (Launch_install.error_message e)
  in
  let commands i =
    List.map
      (fun (s : Launch_install.server) -> s.command)
      (Launch_install.servers i Claude)
  in
  let switched =
    load (function "MESH_OPAM_SWITCH" -> Some (t ^ "/alias/..") | _ -> None)
  in
  Alcotest.(check words)
    "link before .."
    [ t ^ "/opt/switches/bin/mesh-board-mcp" ]
    (commands switched);
  let explicit_bridge directory =
    let env = function
      | "MESH_BIN_DIR" -> Some directory
      | "MESH_OPAM_SWITCH" -> Some (t ^ "/alias/..")
      | _ -> None
    in
    Launch_install.mesh_executable ~env ~source_dir:"/nonexistent" "mesh-board-mcp"
    |> Result.map_error Launch_install.error_message
  in
  let missing_bundle = t ^ "/missing-bundle" in
  Alcotest.(check (result string string))
    "explicit missing bundle keeps its bridge path"
    (Ok (missing_bundle ^ "/mesh-board-mcp")) (explicit_bridge missing_bundle);
  Alcotest.(check (result string string))
    "relative bundle directory is refused"
    (Error "MESH_BIN_DIR must be an absolute directory") (explicit_bridge "./bin");
  let bin = t ^ "/bin" in
  let later = load (function "MESH_BIN_DIR" -> Some bin | _ -> None) in
  Alcotest.(check words) "nothing installed yet" [] (commands later);
  Alcotest.(check int)
    "no project hook yet" 0
    (List.length (Launch_install.project_hooks later Claude));
  List.iter
    (fun n -> executable (bin ^ "/" ^ n))
    [ "mesh-board-mcp"; "work-mcp"; "work-read" ];
  Alcotest.(check words)
    "installed after load"
    [ bin ^ "/mesh-board-mcp"; bin ^ "/work-mcp" ]
    (commands later);
  Alcotest.(check int)
    "project hook after load" 1
    (List.length (Launch_install.project_hooks later Claude));
  let disabled =
    load (function
      | "MESH_BIN_DIR" -> Some bin
      | "MESH_PROJECT_HOOKS" -> Some "\u{00a0}OfF\u{2003}"
      | _ -> None)
  in
  Alcotest.(check int) "Unicode whitespace around the project switch" 0
    (List.length (Launch_install.project_hooks disabled Claude))

(* A source checkout without bin/mesh-event (no Python script there): the
   state hook is the opam switch's native mesh-event, and a hook an earlier
   launch wrote with the checkout's path is replaced, not kept beside it. *)
let test_event_helper_source_checkout () =
  let t = Unix.realpath (temp_dir ()) in
  let checkout = t ^ "/checkout" and switch = t ^ "/switch" in
  List.iter
    (fun p -> Unix.mkdir p 0o700)
    [ checkout; checkout ^ "/bin"; switch; switch ^ "/bin" ];
  let executable path =
    let oc = open_out path in
    output_string oc "#!/bin/sh\n";
    close_out oc;
    Unix.chmod path 0o755
  in
  executable (switch ^ "/bin/mesh-event");
  let env = function "MESH_OPAM_SWITCH" -> Some switch | _ -> None in
  let load () =
    match Launch_install.load ~env ~source_dir:checkout ~hooks with
    | Ok i -> i
    | Error e -> Alcotest.fail (Launch_install.error_message e)
  in
  let native = switch ^ "/bin/mesh-event" and old = checkout ^ "/bin/mesh-event" in
  let install = load () in
  Alcotest.(check string)
    "no bin/mesh-event in the checkout: the switch's" native
    (Launch_install.event_helper install);
  let has json needle =
    let n = String.length needle and l = String.length json in
    let rec go i = i + n <= l && (String.sub json i n = needle || go (i + 1)) in
    go 0
  in
  let earlier =
    Printf.sprintf
      {|{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"%s claude","timeout":5}]}]}}|}
      old
  in
  (match Launch_resume.claude_args install fs [ "--settings"; earlier ] with
  | Error e -> Alcotest.fail (Launch_resume.message e)
  | Ok args -> (
      match List.rev (Launch_resume.Arg.render args) with
      | json :: _ ->
          Alcotest.(check bool) "the checkout's hook is dropped" false (has json old);
          Alcotest.(check bool) "the native hook is written" true
            (has json (native ^ " claude"))
      | [] -> Alcotest.fail "no settings"));
  executable old;
  Alcotest.(check string)
    "a checkout that has bin/mesh-event keeps it" old
    (Launch_install.event_helper (load ()))

(* The decoder against Python 3.12's json.loads: [Syntax] exactly when Python
   raises; the strict refusals only for text Python reads. Nesting counts
   arrays and objects, not the scalar inside. *)
let test_json_decode () =
  let kind text =
    match J.decode text with
    | Ok _ -> "ok"
    | Error (J.Syntax _) -> "syntax"
    | Error (J.Duplicate_key _) -> "duplicate"
    | Error J.Lone_surrogate -> "surrogate"
    | Error J.Non_finite -> "non-finite"
    | Error J.Float_overflow -> "overflow"
    | Error J.Integer_too_large -> "integer"
    | Error J.Too_deep -> "deep"
    | Error J.Invalid_utf8 -> "utf8"
  in
  let nested_objects n =
    String.concat "" (List.init n (fun _ -> {|{"k":|}))
    ^ "0" ^ String.make n '}'
  in
  List.iter
    (fun (text, expected) -> Alcotest.(check string) text expected (kind text))
    [
      ({|{"a":1,"a":2}|}, "duplicate");
      ({|{"a":1,"a"}|}, "syntax");
      ({|{"a":1,"a":2 x}|}, "syntax");
      ({|[NaN]|}, "non-finite");
      ({|[-Infinity, Infinity]|}, "non-finite");
      ({|[-NaN]|}, "syntax");
      ({|[NaN x]|}, "syntax");
      ({|[1e400]|}, "overflow");
      ({|[1e400,]|}, "syntax");
      ({|[123456789012345678901234567890]|}, "integer");
      ({|["\ud800"]|}, "surrogate");
      ({|["\udc00"]|}, "surrogate");
      ({|["\ud800A"]|}, "surrogate");
      ({|["\ud800\uzzzz"]|}, "syntax");
      ({|["\ud800"|}, "syntax");
      ({|["😀"]|}, "ok");
      ("[\"\xff\"]", "utf8");
      ("[\"\xff\" x]", "syntax");
      (String.make 512 '[' ^ "0" ^ String.make 512 ']', "ok");
      (String.make 512 '[' ^ String.make 512 ']', "ok");
      (String.make 513 '[' ^ String.make 513 ']', "deep");
      (nested_objects 512, "ok");
      (nested_objects 513, "deep");
    ];
  (* repr(math.ldexp(1, e)) of Python 3.12: below a power of two the closest
     decimal at a length may not read back where a neighbour does. *)
  List.iter
    (fun (e, s) ->
      Alcotest.(check string) s s (J.float_repr (Float.ldexp 1. e)))
    [
      (-24, "5.960464477539063e-08");
      (-1074, "5e-324");
      (-1022, "2.2250738585072014e-308");
      (1023, "8.98846567431158e+307");
      (60, "1.152921504606847e+18");
      (-100, "7.888609052210118e-31");
      (200, "1.6069380442589903e+60");
    ];
  (* tomllib integers in base 16, 8 and 2 fit up to OCaml's max_int
     (2^62 - 1); beyond, Unsupported (-1 here). *)
  let toml text =
    match Launch_toml.loads text with
    | Ok [ ("x", Launch_toml.Int i) ] -> Some i
    | Ok _ | Error Launch_toml.Invalid -> None
    | Error Launch_toml.Unsupported -> Some (-1)
  in
  List.iter
    (fun (text, expected) ->
      Alcotest.(check (option int)) text (Some expected) (toml text))
    [
      ("x=0x1000000000000000", 1 lsl 60);
      ("x=0x3FFFFFFFFFFFFFFF", max_int);
      ("x=0x0003fff_ffff_ffff_ffff", max_int);
      ("x=0x4000000000000000", -1);
      ("x=0o377777777777777777777", max_int);
      ("x=0o400000000000000000000", -1);
      ("x=0b1" ^ String.make 61 '1', max_int);
      ("x=0b1" ^ String.make 62 '0', -1);
    ]

(* python-vectors.json: cases of the parity test's driver with Python's answer
   (resumeargs.py, launchplan.py run under [python3 -I] with an empty helper
   directory), committed as data so that [dune runtest] alone checks the
   security-relevant ones: owner options Codex must refuse, restrictive
   options read after an unknown option, agy's single-dash words, another
   installation's board server. *)
let test_python_vectors () =
  let text =
    In_channel.with_open_bin "python-vectors.json" In_channel.input_all
  in
  let rows =
    match J.decode text with
    | Ok (J.List rows) -> rows
    | _ -> Alcotest.fail "vectors"
  in
  let field k = function
    | J.Object f -> (
        match List.assoc_opt k f with Some v -> v | None -> J.Null)
    | _ -> J.Null
  in
  let str = function J.String s -> s | _ -> Alcotest.fail "string" in
  let strs = function
    | J.List l -> List.map str l
    | _ -> Alcotest.fail "list"
  in
  let opt = function Some s -> J.String s | None -> J.Null in
  let resumable c =
    Option.get (Launch_agent.Resumable.of_string (str (field "kind" c)))
  in
  Alcotest.(check bool) "vectors present" true (List.length rows >= 15);
  List.iter
    (fun row ->
      let c = field "case" row in
      let ocaml =
        match str (field "op" c) with
        | "refusal" ->
            opt
              (Launch_plan.refusal
                 (Option.get
                    (Launch_agent.Preset.of_string (str (field "kind" c))))
                 (strs (field "tokens" c)))
        | "restriction" ->
            opt
              (Launch_grammar.restriction (resumable c)
                 (strs (field "words" c)))
        | "resume" -> (
            match resume (resumable c) (strs (field "argv" c)) with
            | Ok w ->
                J.Object [ ("ok", J.List (List.map (fun s -> J.String s) w)) ]
            | Error m -> J.Object [ ("refused", J.String m) ])
        | op -> Alcotest.fail op
      in
      let show v = J.encode ~ensure_ascii:false J.Compact v in
      Alcotest.(check string) (show c) (show (field "python" row)) (show ocaml))
    rows

let test_plan () =
  let bin = temp_dir () in
  let install = install ~bin ~executables:[ "mesh-board-mcp"; "work-read" ] in
  let command p =
    match Launch_plan.build install p with
    | Ok t -> Launch_plan.command t
    | Error _ -> Alcotest.fail "build"
  in
  let custom_notes =
    [ "codex"; "-c"; {|mcp_servers.mesh-notes.command="/opt/custom/notes"|} ]
  in
  Alcotest.(check words)
    "custom Notes entry survives when Mesh Notes is off" custom_notes
    (Result.get_ok (Launch_codex_config.strip_board custom_notes));
  let generated_notes =
    [ "codex"; "-c"; {|mcp_servers.mesh-notes.command="/opt/mesh/mesh-board-mcp"|};
      "-c"; {|mcp_servers.mesh-notes.args=["--notes"]|} ]
  in
  Alcotest.(check words)
    "previously generated Mesh Notes entry is stripped" [ "codex" ]
    (Result.get_ok (Launch_codex_config.strip_board generated_notes));
  let codex = command Codex_yolo in
  Alcotest.(check words)
    "yolo first, then the Mesh tail"
    ([ "codex"; "--yolo" ] @ codex_tail)
    (List.filteri (fun i _ -> i < 5) codex);
  Alcotest.(check bool)
    "board item" true
    (List.mem
       (Printf.sprintf {|mcp_servers.mesh-board.command="%s/mesh-board-mcp"|}
          bin)
       codex);
  Alcotest.(check bool)
    "project hook" true
    (List.exists
       (String.starts_with
          ~prefix:"hooks.SessionStart=[{hooks=[{type=\"command\",command=")
       codex);
  Alcotest.(check bool)
    "codex has no --yolo" false
    (List.mem "--yolo" (command Codex));
  Alcotest.(check words) "pi" [ "pi"; "-e"; "builtin:mcp" ] (command Pi);
  Alcotest.(check words) "copilot" [ "copilot" ] (command Copilot);
  let refusal = Launch_plan.refusal in
  Alcotest.(check (option string))
    "attached -a" (Some "-a never")
    (refusal Codex [ "-anever" ]);
  Alcotest.(check (option string))
    "config override" (Some "-c approval_policy=\"never\"")
    (refusal Codex [ "-c"; "approval_policy=\"never\"" ]);
  Alcotest.(check (option string))
    "safe" None
    (refusal Codex [ "-a"; "on-request" ]);
  Alcotest.(check (option string))
    "after a positional" (Some "--yolo")
    (refusal Codex [ "x"; "--yolo" ]);
  Alcotest.(check (option string))
    "subcommand anywhere" (Some "resume")
    (refusal Codex [ "--search"; "resume" ]);
  Alcotest.(check (option string))
    "vibe selector" (Some "-c") (refusal Vibe [ "-c" ]);
  List.iter
    (fun (kind, tokens, expected) ->
      Alcotest.(check (option string))
        (String.concat " " tokens) expected (refusal kind tokens))
    [
      (Opencode, [ "--auto" ], Some "--auto");
      (Agy, [ "--dangerously-skip-permissions" ], Some "--dangerously-skip-permissions");
      (Copilot, [ "--yolo" ], Some "--yolo");
      (Copilot, [ "--allow-all" ], Some "--allow-all");
      (Copilot, [ "--allow-all-tools" ], Some "--allow-all-tools");
      (Copilot, [ "--allow-all-paths" ], Some "--allow-all-paths");
      (Copilot, [ "--allow-all-urls" ], Some "--allow-all-urls");
      (Gemini, [ "--yolo" ], Some "--yolo");
      (Gemini, [ "-y" ], Some "-y");
      (Gemini, [ "--approval-mode"; "yolo" ], Some "--approval-mode yolo");
      (Gemini, [ "--approval-mode=yolo" ], Some "--approval-mode yolo");
      (Gemini, [ "hello"; "--yolo" ], Some "--yolo");
      (Vibe, [ "--auto-approve" ], Some "--auto-approve");
      (Vibe, [ "--yolo" ], Some "--yolo");
      (Vibe, [ "--approval-policy"; "auto-approve" ], Some "--approval-policy auto-approve");
      (Vibe, [ "--agent=auto-approve" ], Some "--agent auto-approve");
      (Gemini, [ "--approval-mode"; "plan" ], None);
      (Gemini, [ "--sandbox" ], None);
      (Vibe, [ "--approval-policy"; "ask" ], None);
      (Vibe, [ "--smart-approve" ], None);
      (Copilot, [ "--allow-tool"; "shell(git:*)" ], None);
    ]

let test_text () =
  Alcotest.(check (result words unit))
    "shlex"
    (Ok [ "a b"; "c\\d"; ""; "e\"f" ])
    (Result.map_error
       (fun _ -> ())
       (Launch_shlex.split {|'a b' "c\d" '' e\"f|}));
  Alcotest.(check string) "quote" {|'it'"'"'s'|} (Launch_shlex.quote "it's");
  List.iter
    (fun (f, s) -> Alcotest.(check string) s s (J.float_repr f))
    [
      (1e16, "1e+16");
      (1e-5, "1e-05");
      (0.0001, "0.0001");
      (1.5, "1.5");
      (-0., "-0.0");
      (1e15, "1000000000000000.0");
      (0.1, "0.1");
    ];
  let dotted = Alcotest.(check (option words)) in
  dotted "quoted parts"
    (Some [ "tui"; "raw_output_mode" ])
    (Launch_codex_config.dotted_key {| "tui" . 'raw_output_mode' |});
  dotted "table header"
    (Some [ "tui"; "raw_output_mode" ])
    (Launch_codex_config.dotted_key "[tui]\nraw_output_mode");
  dotted "fallback split"
    (Some [ "a"; "b c" ])
    (Launch_codex_config.dotted_key "a. b c")

(* The Codex rows are those of the session listing's reading
   (Mesh_agent_codex_argv), which resumed_codex_id delegates to. *)
let test_codex_table () =
  let names pred =
    List.sort compare
      (List.filter_map
         (fun (n, c) -> if pred c then Some n else None)
         (Launch_grammar.table Codex))
  in
  let sorted = List.sort compare in
  Alcotest.(check words)
    "takes a value"
    (sorted Mesh_agent_codex_argv.takes_value)
    (names (function
      | Launch_grammar.Keep_value | Drop_value -> true
      | _ -> false));
  Alcotest.(check words)
    "flags"
    (sorted Mesh_agent_codex_argv.flags)
    (names (function
      | Launch_grammar.Keep_flag | Drop_flag -> true
      | _ -> false))

let test_agent_catalogs () =
  let module Capability = Mesh_agentcap in
  let supported feature =
    List.filter_map
      (fun agent ->
        match Capability.status agent feature with
        | Capability.Supported -> Some (Capability.agent_name agent)
        | Capability.Unavailable | Capability.Unknown -> None)
      Capability.agents
  in
  let check name expected actual =
    Alcotest.(check (list string)) name
      (List.sort String.compare expected)
      (List.sort String.compare actual)
  in
  check "launch agents agree with the capability matrix"
    (List.map Capability.agent_name Capability.agents)
    (List.map Launch_agent.Agent.to_string Launch_agent.Agent.all);
  check "History agents agree with the capability matrix"
    (supported Capability.History)
    (List.map Mesh_history_state.Agent.to_string Mesh_history_state.Agent.all);
  (* History_resume resolves Pi's transcript directly. The generic launch
     grammar describes the other resume agents. *)
  check "resume agents agree with the capability matrix"
    (supported Capability.Resume)
    (Launch_agent.Agent.to_string Launch_agent.Agent.Pi
     :: List.map Launch_agent.Resumable.to_string Launch_agent.Resumable.all)

let () =
  Random.self_init ();
  Alcotest.run "launch_args"
    [
      ( "resume",
        [
          Alcotest.test_case "codex additions" `Quick test_codex_bypass;
          Alcotest.test_case "resume vectors" `Quick test_resume;
          Alcotest.test_case "strict resume" `Quick test_strict_resume;
          Alcotest.test_case "claude settings" `Quick test_claude_settings;
          Alcotest.test_case "copilot strict JSON" `Quick test_copilot_strict;
          Alcotest.test_case "JSON, floats, TOML integers" `Quick
            test_json_decode;
          Alcotest.test_case "installation" `Quick test_install;
          Alcotest.test_case "state hook of a source checkout" `Quick
            test_event_helper_source_checkout;
          Alcotest.test_case "long argv" `Quick test_long_argv;
          Alcotest.test_case "python vectors" `Quick test_python_vectors;
        ] );
      ( "codex table",
        [ Alcotest.test_case "same as the listing's" `Quick test_codex_table ]
      );
      ("catalogs", [ Alcotest.test_case "agent capabilities" `Quick test_agent_catalogs ]);
      ("plan", [ Alcotest.test_case "build and refusal" `Quick test_plan ]);
      ("text", [ Alcotest.test_case "shlex, floats, keys" `Quick test_text ]);
    ]
