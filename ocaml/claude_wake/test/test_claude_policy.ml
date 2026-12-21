(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Port of tests/test_claudepolicy.py: when Claude delivers Mesh's wake line
   without asking. Every case runs in a throwaway managed directory, user config
   directory and project folder. *)

open Mesh_wake_types

let key = "crossSessionInbound"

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

let write path text =
  mkdir_p (Filename.dirname path);
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

type world = {
  root : string;
  managed : string;
  config : string;
  project : string;
  env : (string * string) list;
}

let with_world f =
  let root = Test_scratch.private_directory "claude-policy-" in
  Fun.protect
    ~finally:(fun () -> rm_rf root)
    (fun () ->
      let w =
        {
          root = Unix.realpath root;
          managed = Filename.concat root "managed";
          config = Filename.concat root "config";
          project = Filename.concat root "project";
          env =
            [
              ("HOME", Filename.concat root "home");
              ("CLAUDE_CONFIG_DIR", Filename.concat root "config");
            ];
        }
      in
      mkdir_p w.managed;
      mkdir_p w.config;
      mkdir_p (Filename.concat w.project ".claude");
      f { w with root = Unix.realpath root })

let abs p = match Abs_path.of_string p with Some a -> a | None -> failwith p

let context ?(euid = Unix.geteuid ()) ?env w =
  {
    Mesh_claude_policy.managed = abs w.managed;
    euid;
    host_env = Sys.getenv_opt;
    session_env = (match env with Some e -> e | None -> w.env);
  }

let delivers_at ?euid ?env w ~cwd argv =
  Mesh_claude_policy.delivers_automatically (context ?euid ?env w)
    ~argv:("claude" :: argv) ~cwd

let delivers ?settings w flags =
  let argv =
    match settings with None -> flags | Some s -> flags @ [ "--settings"; s ]
  in
  delivers_at w ~cwd:w.project argv

let json_obj fields = Yojson.Safe.to_string (`Assoc fields)
let setting v = json_obj [ (key, v) ]
let user w text = write (Filename.concat w.config "settings.json") text

let project_file ?(name = "settings.json") w text =
  write (Filename.concat (Filename.concat w.project ".claude") name) text

let managed_file ?(name = "managed-settings.json") w text =
  write (Filename.concat w.managed name) text

let accept = setting (`String "accept")
let t = Alcotest.(check bool)

let bypass_settings =
  json_obj
    [ ("permissions", `Assoc [ ("defaultMode", `String "bypassPermissions") ]) ]

let test_no_value () =
  with_world (fun w ->
      t "plain" true (delivers w []);
      t "plan" true (delivers w [ "--permission-mode"; "plan" ]);
      List.iter
        (fun flags -> t (String.concat " " flags) false (delivers w flags))
        [
          [ "--dangerously-skip-permissions" ];
          [ "--permission-mode"; "bypassPermissions" ];
          [ "--permission-mode=bypassPermissions" ];
          [ "--allow-dangerously-skip-permissions" ];
        ])

let test_bypass_setting () =
  with_world (fun w ->
      t "command" false (delivers ~settings:bypass_settings w []);
      user w bypass_settings;
      t "user" false (delivers w []))

let test_explicit_accept () =
  with_world (fun w ->
      t "command" true
        (delivers ~settings:accept w [ "--dangerously-skip-permissions" ]);
      user w accept;
      t "user" true (delivers w [ "--dangerously-skip-permissions" ]))

let test_other_values () =
  List.iter
    (fun choice ->
      with_world (fun w ->
          t "command" false (delivers ~settings:(setting choice) w []);
          user w (setting choice);
          t "user" false (delivers w []);
          user w "{}";
          managed_file w (setting choice);
          t "managed" false (delivers w [])))
    [
      `String "refuse";
      `String "hold";
      `String "ACCEPT";
      `String "yes";
      `Int 1;
      `Null;
      `List [ `String "accept" ];
    ]

let test_order () =
  with_world (fun w ->
      user w (setting (`String "refuse"));
      t "command beats user" true (delivers ~settings:accept w []);
      user w accept;
      t "other way" false (delivers ~settings:(setting (`String "refuse")) w []);
      managed_file w accept;
      t "managed accept" true (delivers w []);
      managed_file w (setting (`String "refuse"));
      t "policy beats command" false (delivers ~settings:accept w []))

let test_drop_ins () =
  with_world (fun w ->
      managed_file w (setting (`String "refuse"));
      managed_file ~name:"managed-settings.d/10-a.json" w accept;
      t "drop-in over base" true (delivers w []);
      managed_file ~name:"managed-settings.d/20-b.json" w
        (setting (`String "hold"));
      t "later drop-in" false (delivers w []);
      managed_file ~name:"managed-settings.d/30-c.json" w "{broken";
      t "broken drop-in" false (delivers ~settings:accept w []);
      Unix.unlink (Filename.concat w.managed "managed-settings.d/30-c.json");
      write
        (Filename.concat w.managed "managed-settings.d/.hidden.json")
        "{broken";
      write (Filename.concat w.managed "managed-settings.d/notes.txt") "{broken";
      managed_file ~name:"managed-settings.d/20-b.json" w "{}";
      t "hidden and non-json ignored" true (delivers w []))

let test_too_many_drop_ins () =
  with_world (fun w ->
      for i = 0 to 64 do
        managed_file
          ~name:(Printf.sprintf "managed-settings.d/%03d.json" i)
          w "{}"
      done;
      t "65 drop-ins" false (delivers w []);
      Unix.unlink (Filename.concat w.managed "managed-settings.d/064.json");
      t "64 drop-ins" true (delivers w []))

let test_invalid_below_valid () =
  with_world (fun w ->
      user w (setting (`String "maybe"));
      t "invalid" false (delivers ~settings:accept w []))

let test_project_tightens () =
  with_world (fun w ->
      project_file w accept;
      t "accept ignored under bypass" false
        (delivers w [ "--dangerously-skip-permissions" ]);
      t "accept ignored" true (delivers w []);
      List.iter
        (fun name ->
          List.iter
            (fun choice ->
              project_file ~name w (setting (`String choice));
              t (name ^ choice) false (delivers ~settings:accept w []);
              project_file ~name w "{}")
            [ "refuse"; "hold"; "bogus" ])
        [ "settings.json"; "settings.local.json" ];
      project_file w (setting (`String "refuse"));
      user w accept;
      t "refuse under accept" false (delivers w []))

let test_setting_sources () =
  with_world (fun w ->
      user w (setting (`String "refuse"));
      t "project only" true (delivers w [ "--setting-sources"; "project" ]);
      project_file w (setting (`String "refuse"));
      user w accept;
      t "user only" true (delivers w [ "--setting-sources"; "user" ]);
      t "local only" true (delivers w [ "--setting-sources=local" ]);
      user w (setting (`String "refuse"));
      t "user refuses" false (delivers w [ "--setting-sources"; "user" ]);
      t "project refuses" false (delivers w [ "--setting-sources"; "project" ]);
      t "bogus" false (delivers w [ "--setting-sources"; "bogus" ]))

let test_command_file () =
  with_world (fun w ->
      write (Filename.concat w.project "extra.json") accept;
      user w (setting (`String "refuse"));
      t "relative file" true (delivers w [ "--settings"; "extra.json" ]);
      t "missing file" false (delivers w [ "--settings"; "missing.json" ]))

let test_two_values_or_dangling () =
  with_world (fun w ->
      t "two" false (delivers ~settings:"{}" w [ "--settings"; "{}" ]);
      t "dangling" false (delivers w [ "--settings" ]);
      t "setting-sources dangling" false (delivers w [ "--setting-sources" ]))

let test_config_dir () =
  with_world (fun w ->
      let other = Filename.concat w.root "other-config" in
      write (Filename.concat other "settings.json") (setting (`String "refuse"));
      t "default" true (delivers w []);
      t "other config dir" false
        (delivers_at
           ~env:
             [
               ("HOME", Filename.concat w.root "home");
               ("CLAUDE_CONFIG_DIR", other);
             ]
           w ~cwd:w.project []);
      let home = Filename.concat w.root "h" in
      write
        (Filename.concat home ".claude/settings.json")
        (setting (`String "hold"));
      t "home" false (delivers_at ~env:[ ("HOME", home) ] w ~cwd:w.project []);
      t "relative config dir" false
        (delivers_at ~env:[ ("CLAUDE_CONFIG_DIR", "rel") ] w ~cwd:w.project []))

let test_malformed () =
  with_world (fun w ->
      List.iter
        (fun bad ->
          user w bad;
          t bad false (delivers w []))
        [ "{not json"; "[]"; "\"accept\""; "\xff"; ""; "\xef\xbb\xbf{}" ];
      user w "{}";
      t "empty object" true (delivers w []);
      user w (String.make ((1024 * 1024) + 1) 'x');
      t "too large" false (delivers w []);
      user w ("{\"a\":\"" ^ String.make ((1024 * 1024) - 20) 'x' ^ "\"}");
      t "just under the bound" true (delivers w []);
      List.iter
        (fun name ->
          project_file ~name w "{";
          t name false (delivers w []);
          project_file ~name w "{}")
        [ "settings.json"; "settings.local.json" ])

let test_duplicate_key_keeps_last () =
  with_world (fun w ->
      user w (Printf.sprintf "{\"%s\":\"refuse\",\"%s\":\"accept\"}" key key);
      t "last wins" true (delivers w [ "--dangerously-skip-permissions" ]))

(* Settings Python's json.loads (and Claude) cannot read: an identifier as a key
   is not JSON, whatever Yojson's lexer accepts. *)
let test_non_json_settings () =
  with_world (fun w ->
      t "command line" false
        (delivers ~settings:"{crossSessionInbound:\"accept\"}" w
           [ "--permission-mode"; "bypassPermissions" ]);
      user w "{crossSessionInbound: \"accept\"}";
      t "user file" false (delivers w []);
      user w "{}";
      project_file w "{a: 1}";
      t "project file" false (delivers w []);
      project_file w "{}";
      List.iter
        (fun bad ->
          user w bad;
          t bad false (delivers w []))
        [
          "{\"a\":NaN}";
          "{\"a\":Infinity}";
          "{\"a\":-Infinity}";
          "{\"a\":1,}";
          "{'a':1}";
          "{\"a\":01}";
          "{\"a\":<\"A\">}";
          "{\"a\":(1,2)}";
          "{\"a\":1}//c";
          "{\"a\":\"\t\"}";
        ];
      user w "{\"a\":-0.5e+3,\"b\":[true,false,null],\"c\":\"\\u00e9\\ud800\"}";
      t "strict JSON still read" true (delivers w []))

let test_unopenable () =
  with_world (fun w ->
      user w accept;
      let file = Filename.concat w.config "settings.json" in
      Unix.chmod file 0;
      let readable =
        try
          Unix.access file [ Unix.R_OK ];
          true
        with Unix.Unix_error _ -> false
      in
      if not readable then t "chmod 0" false (delivers w []);
      Unix.chmod file 0o600)

let test_special_files () =
  with_world (fun w ->
      let file = Filename.concat w.config "settings.json" in
      Unix.mkfifo file 0o600;
      t "user fifo" false (delivers w []);
      Unix.unlink file;
      Unix.mkfifo
        (Filename.concat w.project ".claude/settings.local.json")
        0o600;
      t "local fifo" false (delivers w []);
      Unix.mkfifo (Filename.concat w.managed "managed-settings.json") 0o600;
      t "managed fifo" false (delivers ~settings:accept w []);
      Unix.unlink (Filename.concat w.managed "managed-settings.json");
      Unix.unlink (Filename.concat w.project ".claude/settings.local.json");
      Unix.mkdir file 0o700;
      t "directory" false (delivers w []);
      Unix.rmdir file;
      Unix.symlink "/dev/zero" file;
      t "device" false (delivers w []))

let test_symlink_followed () =
  with_world (fun w ->
      let real = Filename.concat w.root "dotfiles-settings.json" in
      write real (setting (`String "refuse"));
      Unix.symlink real (Filename.concat w.config "settings.json");
      t "refuse" false (delivers w []);
      write real accept;
      t "accept" true (delivers w [ "--dangerously-skip-permissions" ]))

let test_drop_in_directory_is_a_file () =
  with_world (fun w ->
      write
        (Filename.concat w.managed "managed-settings.d")
        "a file, not a directory";
      t "file" false (delivers w []))

let test_relative_cwd () =
  with_world (fun w ->
      t "relative" false (delivers_at w ~cwd:"relative/dir" []);
      t "empty" false (delivers_at w ~cwd:"" []);
      t "nul" false (delivers_at w ~cwd:"/tmp/x\000y" []))

let test_managed_directory () =
  let dir = Abs_path.to_string (Mesh_claude_policy.managed_directory ()) in
  let expected =
    match Mesh_platform.platform with
    | Mesh_platform.Macos -> "/Library/Application Support/ClaudeCode"
    | Mesh_platform.Linux | Mesh_platform.Other _ -> "/etc/claude-code"
  in
  Alcotest.(check string) "directory" expected dir

(* ------------------------------------- the repository root's settings.local.json *)

type repo = { main : string; linked : string }

let with_repo f =
  with_world (fun w ->
      let main = Filename.concat w.root "repos/main"
      and linked = Filename.concat w.root "repos/linked" in
      mkdir_p (Filename.concat main ".git");
      mkdir_p (Filename.concat main "sub/deeper");
      let pointer = Filename.concat main ".git/worktrees/linked" in
      mkdir_p pointer;
      mkdir_p (Filename.concat linked "sub");
      write
        (Filename.concat linked ".git")
        (Printf.sprintf "gitdir: %s\n" pointer);
      write (Filename.concat pointer "commondir") "../..\n";
      write
        (Filename.concat pointer "gitdir")
        (Printf.sprintf "%s/.git\n" linked);
      mkdir_p (Filename.concat main ".claude");
      f w { main; linked })

let local ?(name = "settings.local.json") folder text =
  write (Filename.concat (Filename.concat folder ".claude") name) text

let in_repo ?euid w cwd flags = delivers_at ?euid w ~cwd flags

let test_root_restriction () =
  List.iter
    (fun settings ->
      List.iter
        (fun pick ->
          with_repo (fun w r ->
              let cwd = pick r in
              t "before" true (in_repo w cwd []);
              local r.main settings;
              t "after" false (in_repo w cwd [])))
        [
          (fun r -> r.main);
          (fun r -> r.main ^ "/sub");
          (fun r -> r.main ^ "/sub/deeper");
          (fun r -> r.linked);
          (fun r -> r.linked ^ "/sub");
        ])
    [
      setting (`String "hold");
      setting (`String "refuse");
      setting (`String "bogus");
      bypass_settings;
    ]

let test_repo_accept_ignored () =
  with_repo (fun w r ->
      local r.main accept;
      t "ignored" true (in_repo w (r.main ^ "/sub") []);
      t "never loosens" false
        (in_repo w (r.main ^ "/sub") [ "--dangerously-skip-permissions" ]))

let test_only_cwd_settings_json () =
  with_repo (fun w r ->
      local ~name:"settings.json" r.main (setting (`String "refuse"));
      t "root's is not read" true (in_repo w (r.main ^ "/sub") []);
      t "own" false (in_repo w r.main []);
      local ~name:"settings.json" (r.main ^ "/sub") (setting (`String "refuse"));
      t "cwd's own" false (in_repo w (r.main ^ "/sub") []))

let test_older_copy () =
  with_repo (fun w r ->
      local (r.main ^ "/sub") (setting (`String "hold"));
      t "deeper" true (in_repo w (r.main ^ "/sub/deeper") []);
      t "sub" false (in_repo w (r.main ^ "/sub") []);
      local (r.linked ^ "/sub") (setting (`String "hold"));
      t "linked sub" false (in_repo w (r.linked ^ "/sub") []))

let test_foreign_owner () =
  with_repo (fun w r ->
      local r.main (setting (`String "hold"));
      t "root not owned" true
        (in_repo ~euid:(Unix.geteuid () + 1) w (r.main ^ "/sub") []);
      local (r.main ^ "/sub") (setting (`String "hold"));
      t "cwd copy still read" false
        (in_repo ~euid:(Unix.geteuid () + 1) w (r.main ^ "/sub") []))

let test_home_is_never_the_store () =
  with_repo (fun w r ->
      let env = [ ("HOME", r.main); ("CLAUDE_CONFIG_DIR", w.config) ] in
      local r.main (setting (`String "hold"));
      t "home" true (delivers_at ~env w ~cwd:(r.main ^ "/sub") []))

(* Python's os.path.realpath and os.path.expanduser raise ValueError on a NUL
   byte (the verdict is then False); the byte-wise port must not read it as an
   ordinary missing path, which would let a linked worktree's root pass for a
   store and end in a delivery. Each case was compared with Python. *)
let test_nul_in_path () =
  with_repo (fun w r ->
      t "baseline" true (in_repo w r.linked []);
      let nul_home =
        [ ("HOME", "/x\000y"); ("CLAUDE_CONFIG_DIR", w.config) ]
      in
      t "home with NUL" false (delivers_at ~env:nul_home w ~cwd:r.linked []);
      t "home with NUL, plain folder" false
        (delivers_at ~env:nul_home w ~cwd:(r.main ^ "/sub") []);
      let rel_home = [ ("HOME", "x\000y"); ("CLAUDE_CONFIG_DIR", w.config) ] in
      t "relative home with NUL" false
        (delivers_at ~env:rel_home w ~cwd:r.linked []);
      t "cwd with NUL" false (in_repo w (r.linked ^ "/su\000b") []);
      t "cwd with NUL after dotdot" false
        (in_repo w (r.linked ^ "/\000/..") []);
      t "tilde user with NUL" false (in_repo w "~a\000b/x" []);
      t "settings path, tilde user with NUL" false
        (delivers_at w ~cwd:r.linked [ "--settings"; "~a\000b/x.json" ]))

(* The helpers Python does not make raise on a NUL byte keep not raising. *)
let test_nul_helpers_as_python () =
  let s = Alcotest.(check string) in
  s "normpath" "/" (Mesh_pycompat.normpath "/x\000y/..");
  s "join" "/x\000/y" (Mesh_pycompat.join "/x\000" "y");
  s "path_join" "/x\000/y" (Mesh_pycompat.path_join "/x\000" "y");
  Alcotest.(check (option string))
    "which, directory" None
    (Mesh_pycompat.which ~path:"/tmp/a\000b:/nonexistent" "claude");
  Alcotest.(check (option string))
    "which, name" None
    (Mesh_pycompat.which ~path:"/usr/bin" "cla\000ude");
  Alcotest.check_raises "realpath"
    (Invalid_argument "lstat: embedded null character in path") (fun () ->
      ignore (Mesh_pycompat.realpath "/tmp/\000/.."))

let test_unjudgeable_root () =
  with_repo (fun w r ->
      t "ok" true (in_repo w r.linked []);
      let pointer = Filename.concat r.main ".git/worktrees/linked" in
      write (Filename.concat pointer "gitdir") "/somewhere/else/.git\n";
      t "does not lead back" false (in_repo w r.linked []);
      write
        (Filename.concat pointer "gitdir")
        (Printf.sprintf "%s/.git\n" r.linked);
      write (Filename.concat pointer "commondir") "../../elsewhere\n";
      t "wrong commondir" false (in_repo w r.linked []);
      write (Filename.concat pointer "commondir") "../..\n";
      write (Filename.concat r.linked ".git") "gitdir: \n";
      t "empty pointer" false (in_repo w r.linked []))

let test_special_repository_entry () =
  with_repo (fun w r ->
      Unix.symlink (r.main ^ "/.git") (r.main ^ "/sub/deeper/.git");
      t "symlinked entry" false (in_repo w (r.main ^ "/sub/deeper") []);
      Unix.mkfifo (r.linked ^ "/sub/.git") 0o600;
      t "fifo entry" false (in_repo w (r.linked ^ "/sub") []))

let test_submodule () =
  with_repo (fun w r ->
      let m = r.main ^ "/module" in
      mkdir_p (m ^ "/inside");
      write (m ^ "/.git")
        (Printf.sprintf "gitdir: %s/.git/modules/module\n" r.main);
      local r.main (setting (`String "hold"));
      t "own root" true (in_repo w (m ^ "/inside") []))

let test_unreadable_root_file () =
  with_repo (fun w r ->
      Unix.mkfifo (r.main ^ "/.claude/settings.local.json") 0o600;
      t "fifo" false (in_repo w (r.main ^ "/sub") []))

let test_outside_repository () =
  with_world (fun w ->
      t "plain" true (delivers w []);
      project_file ~name:"settings.local.json" w (setting (`String "hold"));
      t "own local" false (delivers w []))

let test_symlinked_cwd () =
  with_repo (fun w r ->
      let link = w.root ^ "/link-to-sub" in
      Unix.symlink (r.main ^ "/sub") link;
      local r.main (setting (`String "refuse"));
      t "through a link" false (in_repo w link []))

let test_dotdot_after_symlink () =
  with_world (fun w ->
      mkdir_p (w.root ^ "/y/z");
      let physical = w.root ^ "/y/proj" in
      mkdir_p (physical ^ "/.claude");
      write (physical ^ "/.claude/settings.json") (setting (`String "hold"));
      mkdir_p (w.root ^ "/x");
      Unix.symlink (w.root ^ "/y/z") (w.root ^ "/x/lnk");
      t "physical" false (delivers_at w ~cwd:physical []);
      t "given" false (delivers_at w ~cwd:(w.root ^ "/x/lnk/../proj") []))

let test_project_config_root () =
  with_world (fun w ->
      t "plain" true (delivers w []);
      t "spaced" false (delivers w [ "--project-config-root"; "/elsewhere" ]);
      t "joined" false (delivers w [ "--project-config-root=/elsewhere" ]))

let test_verdict_reasons () =
  with_world (fun w ->
      let verdict argv =
        Mesh_claude_policy.evaluate (context w) ~argv:("claude" :: argv)
          ~cwd:w.project
      in
      (match verdict [ "--dangerously-skip-permissions" ] with
      | Typed_notice Bypass_without_accept -> ()
      | Delivers_automatically | Typed_notice _ -> Alcotest.fail "bypass");
      (match verdict [ "--settings"; setting (`String "hold") ] with
      | Typed_notice (Setting_is Setting.Hold) -> ()
      | Delivers_automatically | Typed_notice _ -> Alcotest.fail "hold");
      (match verdict [ "--settings"; setting (`String "x") ] with
      | Typed_notice (Unrecognised_value Command_line) -> ()
      | Delivers_automatically | Typed_notice _ -> Alcotest.fail "invalid");
      match verdict [ "--project-config-root=/x" ] with
      | Typed_notice Moves_project_root -> ()
      | Delivers_automatically | Typed_notice _ -> Alcotest.fail "root")

(* Python's json.loads refuses an integer literal of more than 4300 digits (the
   default limit of int(); the sign does not count), so a settings file holding
   one is unreadable for Python: it must be unreadable here too, in every tier.
   A long fraction or exponent is a float, which has no such limit. *)
let test_long_integers () =
  let digits = String.make 4301 '1' and fits = String.make 4300 '1' in
  let with_number n = Printf.sprintf "{\"%s\":\"accept\",\"n\":%s}" key n in
  List.iter
    (fun (label, number, expected) ->
      let text = with_number number in
      with_world (fun w ->
          user w text;
          t ("user " ^ label) expected (delivers w []));
      with_world (fun w ->
          project_file w text;
          t ("project " ^ label) expected (delivers w []));
      with_world (fun w ->
          project_file ~name:"settings.local.json" w text;
          t ("local " ^ label) expected (delivers w []));
      with_world (fun w ->
          let file = Filename.concat w.root "cli.json" in
          write file text;
          t ("command file " ^ label) expected
            (delivers w [ "--settings"; file ]));
      with_world (fun w ->
          t ("command inline " ^ label) expected (delivers ~settings:text w [])))
    [
      ("4301 digits", digits, false);
      ("-4301 digits", "-" ^ digits, false);
      ("4300 digits", fits, true);
      ("-4300 digits", "-" ^ fits, true);
      ("long fraction", "1." ^ digits, true);
      ("long mantissa with exponent", digits ^ "e1", true);
    ]

let test_host_home () =
  let context =
    Mesh_claude_policy.default_context ~session_env:[ ("HOME", "/session") ]
  in
  Alcotest.(check (option string)) "host home" (Sys.getenv_opt "HOME")
    (context.host_env "HOME");
  Alcotest.(check (option string)) "only home" None (context.host_env "PATH")

let () =
  Alcotest.run "claude_policy"
    [
      ( "effective value",
        [
          Alcotest.test_case "host home" `Quick test_host_home;
          Alcotest.test_case "no value" `Quick test_no_value;
          Alcotest.test_case "bypass setting" `Quick test_bypass_setting;
          Alcotest.test_case "explicit accept" `Quick test_explicit_accept;
          Alcotest.test_case "every other value" `Quick test_other_values;
          Alcotest.test_case "order" `Quick test_order;
          Alcotest.test_case "drop-ins" `Quick test_drop_ins;
          Alcotest.test_case "drop-in bound" `Quick test_too_many_drop_ins;
          Alcotest.test_case "invalid below valid" `Quick
            test_invalid_below_valid;
          Alcotest.test_case "project tightens" `Quick test_project_tightens;
          Alcotest.test_case "setting sources" `Quick test_setting_sources;
          Alcotest.test_case "command file" `Quick test_command_file;
          Alcotest.test_case "two values or dangling" `Quick
            test_two_values_or_dangling;
          Alcotest.test_case "config dir" `Quick test_config_dir;
          Alcotest.test_case "duplicate key" `Quick
            test_duplicate_key_keeps_last;
          Alcotest.test_case "reasons" `Quick test_verdict_reasons;
        ] );
      ( "failing closed",
        [
          Alcotest.test_case "malformed" `Quick test_malformed;
          Alcotest.test_case "non-JSON settings" `Quick test_non_json_settings;
          Alcotest.test_case "integers over 4300 digits" `Quick
            test_long_integers;
          Alcotest.test_case "unopenable" `Quick test_unopenable;
          Alcotest.test_case "special files" `Quick test_special_files;
          Alcotest.test_case "symlink followed" `Quick test_symlink_followed;
          Alcotest.test_case "drop-in dir is a file" `Quick
            test_drop_in_directory_is_a_file;
          Alcotest.test_case "relative cwd" `Quick test_relative_cwd;
          Alcotest.test_case "managed directory" `Quick test_managed_directory;
          Alcotest.test_case "project config root" `Quick
            test_project_config_root;
        ] );
      ( "repository root",
        [
          Alcotest.test_case "restriction reaches every folder" `Quick
            test_root_restriction;
          Alcotest.test_case "accept ignored" `Quick test_repo_accept_ignored;
          Alcotest.test_case "only cwd settings.json" `Quick
            test_only_cwd_settings_json;
          Alcotest.test_case "older copy" `Quick test_older_copy;
          Alcotest.test_case "foreign owner" `Quick test_foreign_owner;
          Alcotest.test_case "home never the store" `Quick
            test_home_is_never_the_store;
          Alcotest.test_case "NUL in a path" `Quick test_nul_in_path;
          Alcotest.test_case "NUL, helpers as Python" `Quick
            test_nul_helpers_as_python;
          Alcotest.test_case "unjudgeable root" `Quick test_unjudgeable_root;
          Alcotest.test_case "special repository entry" `Quick
            test_special_repository_entry;
          Alcotest.test_case "submodule" `Quick test_submodule;
          Alcotest.test_case "unreadable root file" `Quick
            test_unreadable_root_file;
          Alcotest.test_case "outside any repository" `Quick
            test_outside_repository;
          Alcotest.test_case "symlinked cwd" `Quick test_symlinked_cwd;
          Alcotest.test_case "dotdot after symlink" `Quick
            test_dotdot_after_symlink;
        ] );
    ]
