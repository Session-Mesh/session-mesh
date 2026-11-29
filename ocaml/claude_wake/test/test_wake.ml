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
  match Mesh_claude_wake.socket_path_text (abs w.dir) n1 with
  | Some p -> p
  | None -> failwith "path"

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
          (* lone surrogates all decode to U+FFFD: these keys become one *)
          "\"\\ud800\":\"a\",\"\\ud801\":\"b\"";
          "\"\\udc00\":\"a\",\"\\ufffd\":\"b\"";
          "\"\\ud800\":\"a\",\"\xef\xbf\xbd\":\"b\"";
          (* a pair is one character, equal to its UTF-8 form *)
          "\"\\ud83d\\ude00\":\"a\",\"\xf0\x9f\x98\x80\":\"b\"";
        ]);
  match
    Mesh_claude_wake_request.decode
      {|{"op":"delivers","argv":["claude"],"cwd":"/","env":{"HOME":"/a","PATH":"/b"}}|}
  with
  | Ok _ -> ()
  | Error e -> Alcotest.fail e

let test_version_check_context () =
  with_world (fun w ->
      let record = w.root ^ "/record" in
      write ~perm:0o755 (w.bin ^ "/claude")
        (Printf.sprintf
           "#!/bin/sh\n\
            { pwd; ls -l /proc/self/fd/0; echo \"$@\"; } > %s\n\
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
      Alcotest.(check bool)
        "short fallback" true
        (Str_find.contains chosen
           (Printf.sprintf "/session-mesh-%d-" (Unix.getuid ()))
        && String.length chosen < 103 - 25);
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
           (Mesh_claude_wake.ensure_directory (abs (w.root ^ "/file")))))

let test_socket_path_bounds () =
  with_world (fun w ->
      let dir =
        match Mesh_claude_wake.ensure_directory (abs w.dir) with
        | Some d -> d
        | None -> Alcotest.fail "private directory"
      in
      Alcotest.(check (option string))
        "fits, and the typed path is the text one"
        (Mesh_claude_wake.socket_path_text (abs w.dir) n1)
        (Option.map Socket_path.to_string (Mesh_claude_wake.socket_path dir n1));
      let long = abs ("/" ^ String.make 90 'x') in
      Alcotest.(check bool)
        "too long" true
        (Option.is_none (Mesh_claude_wake.socket_path_text long n1));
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

let () =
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
        ] );
      ( "directory and socket",
        [
          Alcotest.test_case "wake directory" `Quick test_wake_directory;
          Alcotest.test_case "ensure directory" `Quick test_ensure_directory;
          Alcotest.test_case "socket path" `Quick test_socket_path_bounds;
          Alcotest.test_case "absolute path concat" `Quick test_abs_path_concat;
          Alcotest.test_case "clear socket" `Quick test_clear_socket;
        ] );
    ]
