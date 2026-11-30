(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Port of the launch-side tests of tests/test_claudewake.py. The "claude" of a
   session is a shell script that prints a version. *)

open Mesh_wake_types

let rec rm_rf path =
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      (try Unix.chmod path 0o700 with Unix.Unix_error _ -> ());
      Array.iter (fun n -> rm_rf (Filename.concat path n)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error _ -> ()

let rec mkdir_p path =
  if not (Sys.file_exists path) then begin
    mkdir_p (Filename.dirname path);
    Unix.mkdir path 0o755
  end

let write ?(perm = 0o644) path text =
  mkdir_p (Filename.dirname path);
  Out_channel.with_open_bin path (fun oc -> output_string oc text);
  Unix.chmod path perm

let abs p = match Abs_path.of_string p with Some a -> a | None -> failwith p
let nonce s = match Nonce.of_string s with Some n -> n | None -> failwith s
let n1 = nonce "0123456789abcdef0123456789abcdef"
let n2 = nonce "fedcba9876543210fedcba9876543210"

type w = {
  root : string;
  bin : string;
  dir : string;
  cwd : string;
  config : string;
  env : (string * string) list;
}

let with_world ?(version = "2.1.325 (Claude Code)") f =
  let root = Unix.realpath (Test_scratch.private_directory "claude-wake-") in
  Fun.protect
    ~finally:(fun () -> rm_rf root)
    (fun () ->
      let bin = root ^ "/bin"
      and config = root ^ "/config"
      and cwd = root ^ "/project" in
      write ~perm:0o755 (bin ^ "/claude")
        (Printf.sprintf "#!/bin/sh\necho '%s'\n" version);
      mkdir_p config;
      mkdir_p cwd;
      f
        {
          root;
          bin;
          dir = root ^ "/wake";
          cwd;
          config;
          env =
            [
              ("PATH", bin ^ ":/usr/bin:/bin");
              ("HOME", root ^ "/home");
              ("CLAUDE_CONFIG_DIR", config);
            ];
        })

let context ?env w =
  {
    Mesh_claude_policy.managed = abs (w.root ^ "/no-managed");
    euid = Unix.geteuid ();
    host_env = Sys.getenv_opt;
    session_env = (match env with Some e -> e | None -> w.env);
  }

let launch ?(board = Mesh_claude_wake.Board_entry_present) ?env w command =
  Mesh_claude_wake.launch_command ~context:(context ?env w) ~command ~nonce:n1
    ~directory:(abs w.dir) ~cwd:w.cwd ~board

let socket w =
  match Mesh_claude_wake.ensure_directory (abs w.dir) with
  | None -> failwith "directory"
  | Some dir -> (
      match Mesh_claude_wake.socket_path dir n1 with
      | Some p -> Socket_path.to_string p
      | None -> failwith "path")

let check_kept msg expected = function
  | Mesh_claude_wake.Kept k when k = expected -> ()
  | Mesh_claude_wake.Kept _ | Mesh_claude_wake.Socket_added _ ->
      Alcotest.fail msg

let test_adds_only_the_socket () =
  with_world (fun w ->
      match launch w "claude --resume abc" with
      | Mesh_claude_wake.Socket_added c ->
          Alcotest.(check string)
            "command"
            (Printf.sprintf "claude --resume abc --messaging-socket-path %s"
               (socket w))
            c;
          Alcotest.(check bool)
            "no setting" false
            (String.length c > 0 && Str_find.contains c "--settings");
          Alcotest.(check bool)
            "state file" true
            (Sys.file_exists (w.dir ^ "/wake-lines.json"))
      | Mesh_claude_wake.Kept _ -> Alcotest.fail "no socket")

let test_unchanged_cases () =
  with_world (fun w ->
      check_kept "another command" Mesh_claude_wake.Not_claude
        (launch w "codex resume x");
      check_kept "empty" Mesh_claude_wake.Not_claude (launch w "");
      check_kept "unparsable" Mesh_claude_wake.Unparsable_command
        (launch w "claude 'x");
      check_kept "second socket option" Mesh_claude_wake.Has_socket_option
        (launch w "claude --messaging-socket-path /x");
      check_kept "joined option" Mesh_claude_wake.Has_socket_option
        (launch w "claude --messaging-socket-path=/x");
      check_kept "no board" Mesh_claude_wake.No_board_entry
        (launch ~board:Mesh_claude_wake.Board_entry_absent w "claude"))

let test_versions () =
  List.iter
    (fun (version, expected) ->
      with_world ~version (fun w ->
          match (launch w "claude", expected) with
          | Mesh_claude_wake.Socket_added _, true -> ()
          | Mesh_claude_wake.Kept Mesh_claude_wake.Version_unsupported, false ->
              ()
          | _ -> Alcotest.fail version))
    [
      ("2.1.325 (Claude Code)", true);
      ("2.1.324 (Claude Code)", false);
      ("2.2.0 (Claude Code)", true);
      ("3.0.0 (Claude Code)", true);
      ("2.1.325", false);
      ("garbage", false);
      ("2.1.325 (Claude Code) extra", false);
      ("", false);
      ("1.99.999 (Claude Code)", false);
    ]

let test_policy_decides () =
  with_world (fun w ->
      List.iter
        (fun choice ->
          write
            (w.config ^ "/settings.json")
            (Printf.sprintf "{\"crossSessionInbound\":\"%s\"}" choice);
          match launch w "claude" with
          | Mesh_claude_wake.Kept (Mesh_claude_wake.Policy_refuses _) -> ()
          | _ -> Alcotest.fail choice)
        [ "refuse"; "hold" ];
      write (w.config ^ "/settings.json") "{}";
      (match launch w "claude --dangerously-skip-permissions" with
      | Mesh_claude_wake.Kept
          (Mesh_claude_wake.Policy_refuses Bypass_without_accept) ->
          ()
      | _ -> Alcotest.fail "bypass");
      match
        launch w
          "claude --dangerously-skip-permissions --settings \
           '{\"crossSessionInbound\":\"accept\"}'"
      with
      | Mesh_claude_wake.Socket_added _ -> ()
      | Mesh_claude_wake.Kept _ -> Alcotest.fail "explicit accept")

let test_unreadable_setting_never_fails () =
  with_world (fun w ->
      write (w.config ^ "/settings.json") "{broken";
      check_kept "malformed"
        (Mesh_claude_wake.Policy_refuses
           (Unreadable (w.config ^ "/settings.json")))
        (launch w "claude"))

let test_shared_directory_refused () =
  with_world (fun w ->
      mkdir_p w.dir;
      Unix.chmod w.dir 0o755;
      check_kept "shared" Mesh_claude_wake.Directory_not_private
        (launch w "claude");
      Alcotest.(check bool)
        "no state file" false
        (Sys.file_exists (w.dir ^ "/wake-lines.json")))

let test_state_file_created_once () =
  with_world (fun w ->
      (match launch w "claude" with
      | Mesh_claude_wake.Socket_added _ -> ()
      | Mesh_claude_wake.Kept _ -> Alcotest.fail "first");
      let file = w.dir ^ "/wake-lines.json" in
      Alcotest.(check string)
        "initial" "{\"version\":1,\"lines\":[]}"
        (In_channel.with_open_bin file In_channel.input_all);
      Alcotest.(check int)
        "private" 0o600
        ((Unix.stat file).Unix.st_perm land 0o777);
      write ~perm:0o600 file "{\"version\":1,\"lines\":[{\"x\":1}]}";
      (match launch w "claude" with
      | Mesh_claude_wake.Socket_added _ -> ()
      | Mesh_claude_wake.Kept _ -> Alcotest.fail "second");
      Alcotest.(check string)
        "kept" "{\"version\":1,\"lines\":[{\"x\":1}]}"
        (In_channel.with_open_bin file In_channel.input_all))

let test_claude_is_first_on_path () =
  with_world (fun w ->
      let other = w.root ^ "/other" in
      write ~perm:0o755 (other ^ "/claude")
        "#!/bin/sh\necho '1.0.0 (Claude Code)'\n";
      let env =
        List.map
          (fun (k, v) -> if k = "PATH" then (k, other ^ ":" ^ v) else (k, v))
          w.env
      in
      check_kept "first on PATH" Mesh_claude_wake.Version_unsupported
        (launch ~env w "claude");
      let none = List.filter (fun (k, _) -> k <> "PATH") w.env in
      check_kept "default PATH has no claude here"
        Mesh_claude_wake.Version_unsupported
        (launch ~env:(("PATH", w.root ^ "/empty") :: none) w "claude"))

let test_hanging_claude () =
  with_world (fun w ->
      write ~perm:0o755 (w.bin ^ "/claude") "#!/bin/sh\nsleep 30\n";
      let t0 = Unix.gettimeofday () in
      check_kept "hang" Mesh_claude_wake.Version_unsupported (launch w "claude");
      Alcotest.(check bool)
        "not waited for" true
        (Unix.gettimeofday () -. t0 < 8.0))

(* The answer comes at once, but the process stays: the deadline covers its
   exit too, and an answer without an exit is no answer. *)
let test_lingering_claude () =
  with_world (fun w ->
      write ~perm:0o755 (w.bin ^ "/claude")
        "#!/bin/sh\necho '2.1.400 (Claude Code)'\nexec >&- 2>&-\nsleep 8\n";
      let t0 = Unix.gettimeofday () in
      check_kept "lingering" Mesh_claude_wake.Version_unsupported
        (launch w "claude");
      let spent = Unix.gettimeofday () -. t0 in
      Alcotest.(check bool)
        (Printf.sprintf "bounded (%.1fs)" spent)
        true (spent < 5.0))

let test_duplicated_request_field () =
  let n = String.make 32 'a' in
  List.iter
    (fun text ->
      match Mesh_claude_wake_request.decode text with
      | Error _ -> ()
      | Ok _ -> Alcotest.fail ("accepted: " ^ text))
    ([
       {|{"op":"capability","agent":"claude","feature":"resume","agent":"codex"}|};
       {|{"op":"capability","op":"capability","agent":"claude","feature":"resume"}|};
       {|{"op":"socket-path","directory":"/tmp","nonce":"|} ^ n
       ^ {|","directory":"/var"}|};
       {|{"op":"delivers","argv":["claude"],"cwd":"/","env":{"HOME":"/a","HOME":"/b"}}|};
       {|{"op":"capability",agent:"claude","feature":"resume"}|};
     ]
    @ List.map
        (fun keys ->
          "{\"op\":\"delivers\",\"argv\":[\"claude\"],\"cwd\":\"/\",\"env\":{"
          ^ keys ^ "}}")
        [
          (* an escaped key equal to a plain one *)
          "\"HOME\":\"/a\",\"\\u0048OME\":\"/b\"";
          (* a pair is one character, equal to its UTF-8 form *)
          "\"\\ud83d\\ude00\":\"a\",\"\xf0\x9f\x98\x80\":\"b\"";
          "\"\\ud83d\\ude00\":\"a\",\"\\ud83d\\ude00\":\"b\"";
        ]);
  match
    Mesh_claude_wake_request.decode
      {|{"op":"delivers","argv":["claude"],"cwd":"/","env":{"HOME":"/a","PATH":"/b"}}|}
  with
  | Ok _ -> ()
  | Error e -> Alcotest.fail e

(* What the program writes for a request: [None] when it refuses it. *)
let answer text =
  match Mesh_claude_wake_request.decode text with
  | Error _ -> None
  | Ok r -> Some (Mesh_claude_wake_request.run r)

let json_string s = Yojson.Safe.to_string (`String s)

let delivers_field = function
  | Some (`Assoc f) -> List.assoc_opt "delivers" f
  | Some _ | None -> None

(* A lone surrogate in a request is no character: Python's json.dumps writes
   one for each byte of a path that is not UTF-8 (surrogateescape), and the
   path it stands for cannot be read back from U+FFFD. The answer is the safe
   verdict, never a delivery decided on another path. *)
let test_lone_surrogates_never_deliver () =
  with_world (fun w ->
      (* The folder [proj\xff] refuses; [proj\xef\xbf\xbd] does not exist.
         APFS refuses a name that is not UTF-8: the request is answered before
         any path is read, so the assertions hold without the folders. *)
      let refusing file =
        try write file "{\"crossSessionInbound\":\"refuse\"}"
        with Unix.Unix_error _ | Sys_error _ -> ()
      in
      refusing (w.root ^ "/proj\xff/.claude/settings.json");
      refusing (w.root ^ "/cfg\xfe/settings.json");
      mkdir_p (w.root ^ "/plain");
      let quoted s =
        (* [s] JSON-quoted, then [tail] (raw JSON) before the closing quote *)
        let q = json_string s in
        fun tail -> String.sub q 0 (String.length q - 1) ^ tail ^ "\""
      in
      let request ~cwd ~config ~argv ~extra_env =
        Printf.sprintf
          "{\"op\":\"delivers\",\"argv\":[%s],\"cwd\":%s,\"env\":{\"HOME\":%s,\"CLAUDE_CONFIG_DIR\":%s%s}}"
          argv cwd
          (json_string (w.root ^ "/home"))
          config extra_env
      in
      let plain_config = json_string w.config in
      let cases =
        [
          ( "session folder",
            request
              ~cwd:(quoted (w.root ^ "/proj") "\\udcff")
              ~config:plain_config ~argv:"\"claude\"" ~extra_env:"" );
          ( "config directory",
            request
              ~cwd:(json_string (w.root ^ "/plain"))
              ~config:(quoted (w.root ^ "/cfg") "\\udcfe")
              ~argv:"\"claude\"" ~extra_env:"" );
          ( "argument",
            request
              ~cwd:(json_string (w.root ^ "/plain"))
              ~config:plain_config ~argv:"\"claude\",\"\\ud800\"" ~extra_env:""
          );
          ( "environment key",
            request
              ~cwd:(json_string (w.root ^ "/plain"))
              ~config:plain_config ~argv:"\"claude\""
              ~extra_env:",\"X\\udc80\":\"1\"" );
          ( "environment value",
            request
              ~cwd:(json_string (w.root ^ "/plain"))
              ~config:plain_config ~argv:"\"claude\""
              ~extra_env:",\"X\":\"\\udfff\"" );
        ]
      in
      (* The same requests without the surrogate deliver: the refusal is the
         surrogate's doing, not the world's. *)
      Alcotest.(check (option bool))
        "control" (Some true)
        (match
           delivers_field
             (answer
                (request
                   ~cwd:(json_string (w.root ^ "/plain"))
                   ~config:plain_config ~argv:"\"claude\"" ~extra_env:""))
         with
        | Some (`Bool b) -> Some b
        | _ -> None);
      List.iter
        (fun (label, text) ->
          match answer text with
          | Some (`Assoc f) ->
              Alcotest.(check bool)
                (label ^ ": not delivered") true
                (List.assoc_opt "delivers" f = Some (`Bool false));
              Alcotest.(check bool)
                (label ^ ": typed notice") true
                (List.assoc_opt "reason" f = Some (`String "unrepresentable_text"))
          | Some _ | None -> Alcotest.fail (label ^ ": no typed answer"))
        cases;
      (* a launch request: the command stays as it is *)
      let launch =
        Printf.sprintf
          "{\"op\":\"launch\",\"command\":\"claude\",\"nonce\":\"%s\",\"directory\":%s,\"cwd\":%s,\"env\":{\"PATH\":%s},\"board_entry\":true}"
          (Nonce.to_string n1) (json_string w.dir)
          (quoted (w.root ^ "/proj") "\\udcff")
          (json_string (w.bin ^ ":/usr/bin:/bin"))
      in
      match answer launch with
      | Some (`Assoc f) ->
          Alcotest.(check bool)
            "launch: no socket" true
            (List.assoc_opt "socket" f = Some (`Bool false));
          Alcotest.(check bool)
            "launch: typed notice" true
            (List.assoc_opt "reason" f = Some (`String "unrepresentable_text"))
      | Some _ | None -> Alcotest.fail "launch: no typed answer")

(* A version check that times out kills the whole process group: a [claude]
   that started a child of its own leaves nothing behind. *)
let test_version_timeout_kills_the_group () =
  with_world (fun w ->
      let child = w.root ^ "/child" and grandchild = w.root ^ "/grandchild" in
      (* Only the grandchild holds the writing end of [fifo]: it writes one
         byte, then sleeps. That byte then end of file proves it started and
         ended, whenever init reaps it. *)
      let fifo = w.root ^ "/fifo" in
      Unix.mkfifo fifo 0o600;
      let reader =
        Unix.openfile fifo [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0
      in
      Fun.protect ~finally:(fun () -> Unix.close reader) @@ fun () ->
      write ~perm:0o755 (w.bin ^ "/claude")
        (Printf.sprintf
           "#!/bin/sh\n\
            echo $$ > %s\n\
            { printf x; exec sleep 30; } > %s &\n\
            echo $! > %s\n\
            sleep 30\n"
           child fifo grandchild);
      check_kept "timeout" Mesh_claude_wake.Version_unsupported
        (launch w "claude");
      let pid file =
        int_of_string
          (String.trim (In_channel.with_open_bin file In_channel.input_all))
      in
      let alive p =
        match Unix.kill p 0 with
        | () -> true
        | exception Unix.Unix_error (Unix.ESRCH, _, _) -> false
      in
      (* Our own child must be reaped: a zombie of ours still answers kill 0. *)
      Alcotest.(check bool) "child reaped" false (alive (pid child));
      let g = pid grandchild in
      let deadline = Unix.gettimeofday () +. 5.0 in
      let buf = Bytes.create 16 in
      let rec drain started =
        match Unix.read reader buf 0 (Bytes.length buf) with
        | 0 -> started
        | n -> drain (started || n > 0)
        | exception Unix.Unix_error ((Unix.EAGAIN | Unix.EWOULDBLOCK), _, _) ->
            if Unix.gettimeofday () > deadline then false
            else begin
              Unix.sleepf 0.05;
              drain started
            end
      in
      let gone = drain false in
      if not gone then (try Unix.kill g Sys.sigkill with Unix.Unix_error _ -> ());
      Alcotest.(check bool) "grandchild killed" true gone)

(* The socket-path request answers only for a directory checked private, as
   the launch does: never a path in a shared or missing directory. *)
let test_socket_path_request_checks_the_directory () =
  with_world (fun w ->
      let ask dir =
        answer
          (Printf.sprintf "{\"op\":\"socket-path\",\"directory\":%s,\"nonce\":\"%s\"}"
             (json_string dir) (Nonce.to_string n1))
      in
      mkdir_p (w.root ^ "/shared");
      Unix.chmod (w.root ^ "/shared") 0o755;
      Alcotest.(check bool)
        "shared directory" true
        (ask (w.root ^ "/shared") = Some (`Assoc [ ("path", `Null) ]));
      Alcotest.(check bool)
        "missing directory" true
        (ask (w.root ^ "/missing") = Some (`Assoc [ ("path", `Null) ]));
      let path = socket w in
      Alcotest.(check bool)
        "private directory" true
        (ask w.dir = Some (`Assoc [ ("path", `String path) ])))

(* When an operation raises, the answer still carries its verdict field with
   the safe value: a caller that reads [delivers] or [socket] cannot take an
   error for a delivery or a socket. *)
let test_failure_answer_is_explicit () =
  let n = Nonce.to_string n1 in
  List.iter
    (fun (text, field) ->
      match Mesh_claude_wake_request.decode text with
      | Error e -> Alcotest.fail e
      | Ok r -> (
          match Mesh_claude_wake_request.failure_answer r (Failure "boom") with
          | `Assoc f ->
              Alcotest.(check bool)
                (text ^ ": safe value") true
                (List.assoc_opt field f = Some (`Bool false));
              Alcotest.(check bool)
                (text ^ ": error stated") true
                (List.mem_assoc "error" f)
          | _ -> Alcotest.fail text))
    [
      ({|{"op":"delivers","argv":["claude"],"cwd":"/","env":{}}|}, "delivers");
      ( Printf.sprintf
          {|{"op":"launch","command":"claude","nonce":"%s","directory":"/tmp/x","cwd":"/","env":{},"board_entry":true}|}
          n,
        "socket" );
      ( Printf.sprintf {|{"op":"clear-socket","nonce":"%s","directory":"/tmp/x"}|} n,
        "cleared" );
    ];
  (* the launch keeps the command it was given *)
  match
    Mesh_claude_wake_request.decode
      (Printf.sprintf
         {|{"op":"launch","command":"claude --x","nonce":"%s","directory":"/tmp/x","cwd":"/","env":{},"board_entry":true}|}
         n)
  with
  | Error e -> Alcotest.fail e
  | Ok r -> (
      match Mesh_claude_wake_request.failure_answer r Exit with
      | `Assoc f ->
          Alcotest.(check bool)
            "command kept" true
            (List.assoc_opt "command" f = Some (`String "claude --x"))
      | _ -> Alcotest.fail "launch")

let test_version_check_context () =
  with_world (fun w ->
      let record = w.root ^ "/record" in
      write ~perm:0o755 (w.bin ^ "/claude")
        (Printf.sprintf
           "#!/bin/sh\n\
            { pwd; if [ /dev/stdin -ef /dev/null ]; then echo /dev/null; \
            else echo other; fi; echo \"$@\"; } > %s\n\
            echo '2.1.325 (Claude Code)'\n"
           record);
      (match launch w "claude" with
      | Mesh_claude_wake.Socket_added _ -> ()
      | Mesh_claude_wake.Kept _ -> Alcotest.fail "launch");
      let lines =
        String.split_on_char '\n'
          (In_channel.with_open_bin record In_channel.input_all)
      in
      Alcotest.(check string) "neutral folder" "/" (List.nth lines 0);
      Alcotest.(check bool)
        "no input" true
        (Str_find.contains (List.nth lines 1) "/dev/null");
      Alcotest.(check string) "argument" "--version" (List.nth lines 2))

let test_wake_directory () =
  with_world (fun w ->
      let short = abs (w.root ^ "/s") in
      Alcotest.(check string)
        "kept" (Abs_path.to_string short)
        (Abs_path.to_string
           (Mesh_claude_wake.wake_directory ~preferred:short
              ~fallback_root:(abs w.root)));
      let long = abs (w.root ^ "/" ^ String.make 80 'd') in
      let chosen =
        Abs_path.to_string
          (Mesh_claude_wake.wake_directory ~preferred:long
             ~fallback_root:(abs w.root))
      in
      (* <fallback_root>/session-mesh-<uid>-<8 hex>, whatever the length of
         the scratch directory that stands for the fallback root here. *)
      let prefix = Printf.sprintf "session-mesh-%d-" (Unix.getuid ()) in
      let name = Filename.basename chosen in
      let pl = String.length prefix in
      Alcotest.(check string) "fallback parent" w.root (Filename.dirname chosen);
      Alcotest.(check bool)
        "fallback name" true
        (String.length name = pl + 8
        && String.sub name 0 pl = prefix
        && String.for_all
             (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
             (String.sub name pl 8));
      (* Python hashes Path(preferred): a trailing slash, a repeated slash or
         a [.] component name the same directory. *)
      let tag p =
        Abs_path.to_string
          (Mesh_claude_wake.wake_directory ~preferred:(abs p)
             ~fallback_root:(abs w.root))
      in
      let long = Abs_path.to_string long in
      Alcotest.(check string) "trailing slash" chosen (tag (long ^ "/"));
      Alcotest.(check string)
        "dot and double slash" chosen
        (tag (w.root ^ "//./" ^ String.make 80 'd' ^ "/."));
      Alcotest.(check string)
        "preferred normalised" (w.root ^ "/s")
        (tag (w.root ^ "/s/")))

let test_ensure_directory () =
  with_world (fun w ->
      let fresh = abs (w.root ^ "/a/b/fresh") in
      Alcotest.(check bool)
        "created" true
        (Option.is_some (Mesh_claude_wake.ensure_directory fresh));
      Alcotest.(check int)
        "mode" 0o700
        ((Unix.stat (w.root ^ "/a/b/fresh")).Unix.st_perm land 0o777);
      Alcotest.(check bool)
        "again" true
        (Option.is_some (Mesh_claude_wake.ensure_directory fresh));
      mkdir_p (w.root ^ "/shared");
      Unix.chmod (w.root ^ "/shared") 0o755;
      Alcotest.(check bool)
        "shared" true
        (Option.is_none
           (Mesh_claude_wake.ensure_directory (abs (w.root ^ "/shared"))));
      Unix.symlink (w.root ^ "/a") (w.root ^ "/link");
      Alcotest.(check bool)
        "symlink" true
        (Option.is_none
           (Mesh_claude_wake.ensure_directory (abs (w.root ^ "/link"))));
      write (w.root ^ "/file") "x";
      Alcotest.(check bool)
        "file" true
        (Option.is_none
           (Mesh_claude_wake.ensure_directory (abs (w.root ^ "/file"))));
      (* Python checks Path(directory): a trailing slash or [.] after a link
         to a private directory does not make lstat follow it. *)
      Unix.symlink (w.root ^ "/a/b/fresh") (w.root ^ "/private-link");
      List.iter
        (fun spelling ->
          let p = abs (w.root ^ spelling) in
          Alcotest.(check bool)
            ("link " ^ spelling) true
            (Option.is_none (Mesh_claude_wake.ensure_directory p));
          Alcotest.(check bool)
            ("link, present " ^ spelling) true
            (Option.is_none (Mesh_claude_wake.ensure_directory_if_present p)))
        [ "/private-link"; "/private-link/"; "/private-link/."; "/private-link//" ];
      match Mesh_claude_wake.ensure_directory (abs (w.root ^ "/a/b/fresh/")) with
      | None -> Alcotest.fail "trailing slash on a private directory"
      | Some d ->
          Alcotest.(check string)
            "the path checked" (w.root ^ "/a/b/fresh")
            (Abs_path.to_string (Dir.path d)))

let test_socket_path_bounds () =
  with_world (fun w ->
      let dir =
        match Mesh_claude_wake.ensure_directory (abs w.dir) with
        | Some d -> d
        | None -> Alcotest.fail "private directory"
      in
      Alcotest.(check (option string))
        "fits"
        (Some (w.dir ^ "/" ^ Mesh_claude_wake.socket_name n1))
        (Option.map Socket_path.to_string (Mesh_claude_wake.socket_path dir n1));
      let long =
        match
          Mesh_claude_wake.ensure_directory
            (abs (w.root ^ "/" ^ String.make 90 'x'))
        with
        | Some d -> d
        | None -> Alcotest.fail "long private directory"
      in
      Alcotest.(check bool)
        "too long" true
        (Option.is_none (Mesh_claude_wake.socket_path long n1));
      Alcotest.(check bool)
        "per incarnation" true
        (Mesh_claude_wake.socket_name n1 <> Mesh_claude_wake.socket_name n2);
      Alcotest.(check bool)
        "bad name" true
        (Option.is_none (Socket_path.of_name dir "../x.sock")))

(* [concat] keeps the invariant of [Abs_path.of_string]: no NUL byte, and one
   component only. *)
let test_abs_path_concat () =
  let root = abs "/r" in
  List.iter
    (fun name ->
      Alcotest.(check bool)
        (String.escaped name) true
        (Option.is_none (Abs_path.concat root name)))
    [ ""; "."; ".."; "a/b"; "/x"; "a\000b"; "\000" ];
  Alcotest.(check (option string))
    "component" (Some "/r/a.sock")
    (Option.map Abs_path.to_string (Abs_path.concat root "a.sock"));
  Alcotest.(check string)
    "normalize" "//a/b"
    (Abs_path.to_string (Abs_path.normalize (abs "//a/./b//")))

let test_clear_socket () =
  with_world (fun w ->
      let dir =
        match Mesh_claude_wake.ensure_directory (abs w.dir) with
        | Some d -> d
        | None -> Alcotest.fail "dir"
      in
      let path = socket w in
      let s = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
      Unix.bind s (Unix.ADDR_UNIX path);
      Unix.close s;
      Alcotest.(check bool) "there" true (Sys.file_exists path);
      Mesh_claude_wake.clear_socket dir n2;
      Alcotest.(check bool) "other nonce untouched" true (Sys.file_exists path);
      Mesh_claude_wake.clear_socket dir n1;
      Alcotest.(check bool) "removed" false (Sys.file_exists path);
      (* a regular file under the socket's name is left alone *)
      write path "not a socket";
      Mesh_claude_wake.clear_socket dir n1;
      Alcotest.(check bool) "regular file kept" true (Sys.file_exists path))

let in_directory dir f =
  let before = Sys.getcwd () in
  Sys.chdir dir;
  Fun.protect ~finally:(fun () -> Sys.chdir before) f

(* shutil.which of Python 3.12, from a folder holding an executable claude,
   bin/claude, and no tools/claude (only <root>/opt/tools/claude). *)
let test_which_as_python () =
  with_world (fun w ->
      let script = "#!/bin/sh\necho '2.1.325 (Claude Code)'\n" in
      write ~perm:0o755 (w.root ^ "/claude") script;
      write ~perm:0o755 (w.root ^ "/opt/tools/claude") script;
      in_directory w.root (fun () ->
          let which path name = Mesh_pycompat.which ~path name in
          let o = Alcotest.(check (option string)) in
          o "empty PATH" None (which "" "claude");
          o "empty entry" (Some "claude") (which ":" "claude");
          o "relative entry" (Some "bin/claude") (which "bin" "claude");
          o "directory part, not on PATH" None
            (which (w.root ^ "/opt") "tools/claude");
          o "directory part, as given" (Some "bin/claude")
            (which "/nonexistent" "bin//claude");
          o "dot" (Some "./claude") (which "/nonexistent" "./claude"));
      (* os.path.realpath: a link is resolved before the [..] after it. *)
      mkdir_p (w.root ^ "/a/b");
      Unix.symlink (w.root ^ "/a/b") (w.root ^ "/l");
      Alcotest.(check string)
        "realpath" (w.root ^ "/a/x/y")
        (Mesh_pycompat.realpath (w.root ^ "/l/.././x//./y/")))

(* A claude found in an empty PATH entry is run as Python's subprocess runs
   it: after the chdir to /, under each entry of the session's PATH in turn,
   past one that cannot be executed. *)
let test_bare_claude_follows_the_session_path () =
  with_world (fun w ->
      write ~perm:0o755 (w.root ^ "/claude") "#!/bin/sh\nexit 3\n";
      write ~perm:0o644 (w.root ^ "/noexec/claude")
        "#!/bin/sh\necho '2.1.325 (Claude Code)'\n";
      let env =
        [
          ("PATH", ":" ^ w.root ^ "/noexec:" ^ w.bin);
          ("HOME", w.root ^ "/home");
          ("CLAUDE_CONFIG_DIR", w.config);
        ]
      in
      in_directory w.root (fun () ->
          match launch ~env w "claude" with
          | Mesh_claude_wake.Socket_added _ -> ()
          | Mesh_claude_wake.Kept _ -> Alcotest.fail "the session's claude"))

(* Run in a process whose descriptor limit is small (see [fd_probe]). *)
let fd_probe () =
  let ok =
  with_world (fun w ->
      let held = ref [] in
      let rec hoard () =
        match Unix.openfile "/dev/null" [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
        | fd ->
            held := fd :: !held;
            hoard ()
        | exception Unix.Unix_error (Unix.EMFILE, _, _) -> ()
      in
      let release k =
        for _ = 1 to k do
          match !held with
          | fd :: rest ->
              Unix.close fd;
              held := rest
          | [] -> ()
        done
      in
      let free k =
        let got = ref [] in
        (try
           for _ = 1 to k do
             got := Unix.openfile "/dev/null" [ Unix.O_RDONLY ] 0 :: !got
           done
         with Unix.Unix_error _ -> ());
        let n = List.length !got in
        List.iter Unix.close !got;
        n = k
      in
      (* 1: the second /dev/null fails; 2: the pipe fails. *)
      let ok =
        List.for_all
          (fun k ->
            hoard ();
            release k;
            let kept =
              match launch w "claude" with
              | Mesh_claude_wake.Kept _ -> true
              | Mesh_claude_wake.Socket_added _ -> false
            in
            kept && free k)
          [ 1; 2 ]
      in
      ok)
  in
  exit (if ok then 0 else 1)

let test_version_descriptors_released () =
  let self = Sys.executable_name in
  let pid =
    Unix.create_process "/bin/sh"
      [| "/bin/sh"; "-c"; "ulimit -n 64 && exec \"$0\" --fd-probe"; self |]
      Unix.stdin Unix.stdout Unix.stderr
  in
  match snd (Unix.waitpid [] pid) with
  | Unix.WEXITED 0 -> ()
  | _ -> Alcotest.fail "a descriptor of the version check stayed open"

let () =
  if Array.length Sys.argv > 1 && Sys.argv.(1) = "--fd-probe" then fd_probe ();
  Alcotest.run "claude_wake"
    [
      ( "launch",
        [
          Alcotest.test_case "adds only the socket" `Quick
            test_adds_only_the_socket;
          Alcotest.test_case "unchanged cases" `Quick test_unchanged_cases;
          Alcotest.test_case "version" `Quick test_versions;
          Alcotest.test_case "policy decides" `Quick test_policy_decides;
          Alcotest.test_case "unreadable setting" `Quick
            test_unreadable_setting_never_fails;
          Alcotest.test_case "shared directory" `Quick
            test_shared_directory_refused;
          Alcotest.test_case "state file once" `Quick
            test_state_file_created_once;
          Alcotest.test_case "first claude on PATH" `Quick
            test_claude_is_first_on_path;
          Alcotest.test_case "hanging claude" `Slow test_hanging_claude;
          Alcotest.test_case "lingering claude" `Slow test_lingering_claude;
          Alcotest.test_case "duplicated request field" `Quick
            test_duplicated_request_field;
          Alcotest.test_case "version check context" `Quick
            test_version_check_context;
          Alcotest.test_case "lone surrogates never deliver" `Quick
            test_lone_surrogates_never_deliver;
          Alcotest.test_case "version timeout kills the group" `Slow
            test_version_timeout_kills_the_group;
          Alcotest.test_case "failure answer is explicit" `Quick
            test_failure_answer_is_explicit;
          Alcotest.test_case "which as Python" `Quick test_which_as_python;
          Alcotest.test_case "bare claude follows the session PATH" `Quick
            test_bare_claude_follows_the_session_path;
          Alcotest.test_case "version descriptors released" `Quick
            test_version_descriptors_released;
        ] );
      ( "directory and socket",
        [
          Alcotest.test_case "wake directory" `Quick test_wake_directory;
          Alcotest.test_case "ensure directory" `Quick test_ensure_directory;
          Alcotest.test_case "socket path" `Quick test_socket_path_bounds;
          Alcotest.test_case "socket-path request" `Quick
            test_socket_path_request_checks_the_directory;
          Alcotest.test_case "absolute path concat" `Quick test_abs_path_concat;
          Alcotest.test_case "clear socket" `Quick test_clear_socket;
        ] );
    ]
