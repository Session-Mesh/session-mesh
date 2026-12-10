(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_session_cli
module A = Attach_text
module E = Event_translate

let check_string = Alcotest.(check string)
let check_int = Alcotest.(check int)

(* ---- mesh-attach: words, names, lines, hints ---- *)

let test_attach_commands () =
  let is expected args =
    Alcotest.(check bool)
      (String.concat " " args) true
      (A.command_of_args args = expected)
  in
  is A.New_session [];
  is A.Help [ "-h" ];
  is A.Help [ "--help"; "-l" ];
  is A.List_sessions [ "-l"; "x" ];
  is (A.Attach "-x") [ "-x" ];
  is (A.Attach "name") [ "name"; "-l" ];
  is (A.Attach "x") [ "x"; "-h" ]

let test_names () =
  check_string "plain" "proj-term" (A.unique_name ~taken:[] "proj-term");
  check_string "taken" "proj-term-2"
    (A.unique_name ~taken:[ "proj-term" ] "proj-term");
  check_string "gaps" "proj-term-3"
    (A.unique_name ~taken:[ "proj-term"; "proj-term-2" ] "proj-term");
  check_string "runs and ends" "My-Project-dir-term"
    (A.unique_name ~taken:[] "My Project.dir-term");
  check_string "non-ASCII run" "a-b"
    (A.unique_name ~taken:[] "a\xc3\xa9\xe6\x97\xa5b");
  check_string "nothing left" "term" (A.unique_name ~taken:[] "\xc3\xa9");
  check_string "empty" "term" (A.unique_name ~taken:[] "");
  check_string "cut at 32" (String.make 32 'a')
    (A.unique_name ~taken:[] (String.make 40 'a'));
  check_string "home" "home-term" (A.base_name ~cwd:"/");
  check_string "last component" "proj-term" (A.base_name ~cwd:"/a/b/proj")

let test_list_line () =
  let line = A.list_line ~home:"/hm/u" in
  check_string "label and folder"
    "alpha                        ~/work  (2 attached)  \
     \xe2\x80\x9cL\xe2\x80\x9d  \xf0\x9f\x93\x81 F"
    (line
       {
         name = "alpha";
         cwd = "/hm/u/work";
         attached = "2";
         label = Some "L";
         folder = Some "F";
       });
  check_string "nothing after" "b                            /x  (0 attached)"
    (line
       { name = "b"; cwd = "/x"; attached = "0"; label = None; folder = None });
  check_string "every occurrence"
    "n                            ~x~  (1 attached)"
    (line
       {
         name = "n";
         cwd = "/hm/ux/hm/u";
         attached = "1";
         label = None;
         folder = None;
       });
  check_string "long names are not cut"
    "a-very-long-session-name-that-exceeds-28 /x  (0 attached)"
    (line
       {
         name = "a-very-long-session-name-that-exceeds-28";
         cwd = "/x";
         attached = "0";
         label = None;
         folder = None;
       });
  check_string "padding counts characters"
    "\xc3\xa9\xe6\x97\xa5                           /  (0 attached)"
    (line
       {
         name = "\xc3\xa9\xe6\x97\xa5";
         cwd = "/";
         attached = "0";
         label = None;
         folder = None;
       })

let test_hints () =
  check_string "systemd" "systemctl --user start session-mesh-pty"
    (A.start_hint_text A.Systemd);
  let mac =
    A.start_hint_text (A.start_hint_of_platform Mesh_platform.Macos ~uid:501)
  in
  Alcotest.(check bool)
    "darwin kickstart" true
    (String.starts_with
       ~prefix:
         "launchctl kickstart gui/501/io.session-mesh.pty, or, installed \
          without a graphical login,"
       mac);
  Alcotest.(check bool)
    "darwin bootstrap" true
    (let needle =
       "launchctl bootstrap user/501 \
        ~/Library/LaunchAgents/io.session-mesh.pty.plist (if the job is not \
        loaded) then launchctl kickstart user/501/io.session-mesh.pty, or sudo \
        launchctl kickstart system/io.session-mesh.pty for boot-time daemons; \
        rerunning install.sh also works"
     in
     let n = String.length mac and k = String.length needle in
     let rec at i = i + k <= n && (String.sub mac i k = needle || at (i + 1)) in
     at 0);
  Alcotest.(check bool)
    "linux" true
    (A.start_hint_of_platform Mesh_platform.Linux ~uid:1 = A.Systemd)

let test_reset_modes () =
  check_string "reset"
    "\x1b7\x1b[?1049l\x1b8\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1l\x1b>\x1b[>4;0m\x1b[<u\x1b[?25h"
    A.reset_modes;
  check_int "lost" 3 A.lost_status

(* ---- frames ---- *)

let test_frames () =
  let b = Frame_buffer.create () in
  let one = Mesh_wire.encode { kind = 'D'; payload = "hello" } in
  Frame_buffer.add b (String.sub one 0 3);
  Alcotest.(check bool)
    "header incomplete" true
    (Frame_buffer.next b = Frame_buffer.Need_more);
  Frame_buffer.add b (String.sub one 3 4);
  Alcotest.(check bool)
    "payload incomplete" true
    (Frame_buffer.next b = Frame_buffer.Need_more);
  check_int "held" 7 (Frame_buffer.pending b);
  Frame_buffer.add b
    (String.sub one 7 (String.length one - 7)
    ^ Mesh_wire.encode { kind = 'X'; payload = "" });
  Alcotest.(check bool)
    "data" true
    (Frame_buffer.next b = Frame_buffer.Frame (Pty_host.Data, "hello"));
  Alcotest.(check bool)
    "end" true
    (Frame_buffer.next b = Frame_buffer.Frame (Pty_host.End, ""));
  Alcotest.(check bool)
    "nothing more" true
    (Frame_buffer.next b = Frame_buffer.Need_more);
  let big = Frame_buffer.create () in
  Frame_buffer.add big "C\x00\x04\x00\x01";
  Alcotest.(check bool)
    "oversize control frame" true
    (match Frame_buffer.next big with
    | Frame_buffer.Oversize { kind = 'C'; _ } -> true
    | _ -> false);
  let data = Frame_buffer.create () in
  Frame_buffer.add data "D\x00\x10\x00\x00";
  Alcotest.(check bool)
    "a data frame of 1 MiB is allowed" true
    (Frame_buffer.next data = Frame_buffer.Need_more)

(* ---- the session token ---- *)

let test_credentials () =
  let master = String.make 40 'm' in
  let nonce = Session_credentials.nonce_of_bytes (String.make 16 '\x01') in
  check_string "nonce" "01010101010101010101010101010101"
    (Session_credentials.nonce_to_string nonce);
  let token = Session_credentials.issue ~master ~name:"alpha" ~nonce in
  match Mesh_server_auth.Master_token.of_file_text master with
  | Error _ -> Alcotest.fail "master"
  | Ok m ->
      check_string "same as the server's own" token
        (Mesh_server_auth.Master_token.session_token_issue m ~name:"alpha"
           ~nonce:(Session_credentials.nonce_to_string nonce));
      Alcotest.(check bool)
        "the server verifies it" true
        (Mesh_server_auth.Master_token.session_token_signed m token
        = Some ("alpha", Session_credentials.nonce_to_string nonce));
      (* A short master token is accepted by the script, so by this too. *)
      Alcotest.(check bool)
        "short master" true
        (String.length (Session_credentials.issue ~master:"x" ~name:"a" ~nonce)
        > 70)

(* ---- the process ancestry ---- *)

let test_current_session () =
  let parents = [ (50, 40); (40, 30); (30, 1) ] in
  let parent pid = List.assoc_opt pid parents in
  let find ?(named = None) shells pid =
    Current_session.find ~shells ~parent ~pid ~named
  in
  Alcotest.(check (option string))
    "ancestor" (Some "alpha")
    (find [ (30, "alpha") ] 50);
  Alcotest.(check (option string))
    "itself" (Some "alpha")
    (find [ (50, "alpha") ] 50);
  Alcotest.(check (option string)) "none" None (find [ (99, "alpha") ] 50);
  Alcotest.(check (option string))
    "named, live" (Some "alpha")
    (find ~named:(Some "alpha") [ (99, "alpha") ] 50);
  Alcotest.(check (option string))
    "named, gone" None
    (find ~named:(Some "gone") [ (99, "alpha") ] 50);
  Alcotest.(check (option string))
    "the ancestry wins" (Some "beta")
    (find ~named:(Some "alpha") [ (30, "beta"); (99, "alpha") ] 50);
  Alcotest.(check (option string))
    "pid 1 ends the walk" None
    (find [ (1, "init") ] 50)

let test_ancestry_with_non_utf8_command () =
  if Mesh_platform.platform = Linux then
    let dir = Filename.temp_dir "mesh-session-ancestry-" "" in
    let command = "sleep-\xff" in
    let executable = Filename.concat dir command in
    Fun.protect
      ~finally:(fun () ->
        (try Unix.unlink executable
         with Unix.Unix_error (Unix.ENOENT, _, _) -> ());
        Unix.rmdir dir)
      (fun () ->
        Unix.symlink "/bin/sleep" executable;
        let child =
          Unix.create_process executable [| executable; "30" |] Unix.stdin
            Unix.stdout Unix.stderr
        in
        Fun.protect
          ~finally:(fun () ->
            (try Unix.kill child Sys.sigkill
             with Unix.Unix_error (Unix.ESRCH, _, _) -> ());
            ignore (Unix.waitpid [] child))
          (fun () ->
            let rec await_exec attempts =
              match Mesh_platform.process child with
              | Ok row when row.comm = command -> ()
              | _ when attempts > 0 ->
                  Unix.sleepf 0.01;
                  await_exec (attempts - 1)
              | Ok row ->
                  check_string "the kernel reports the non-UTF-8 command"
                    command row.comm
              | Error error ->
                  Alcotest.fail (Mesh_platform.error_to_string error)
            in
            await_exec 200;
            let parent pid =
              match Mesh_platform.process pid with
              | Ok row ->
                  check_string "the kernel reports the non-UTF-8 command"
                    command row.comm;
                  Some row.ppid
              | Error error ->
                  Alcotest.fail (Mesh_platform.error_to_string error)
            in
            Alcotest.(check (option string))
              "ancestry crosses the child" (Some "alpha")
              (Current_session.find
                 ~shells:[ (Unix.getpid (), "alpha") ]
                 ~parent ~pid:child ~named:None)))

(* ---- mesh-rename ---- *)

let parsed args =
  match Rename_args.parse args with
  | Rename_args.Parsed p -> p
  | Help | Usage_error _ ->
      Alcotest.fail ("not parsed: " ^ String.concat " " args)

let usage_error args =
  match Rename_args.parse args with
  | Rename_args.Usage_error m -> m
  | Parsed _ | Help -> Alcotest.fail ("no error: " ^ String.concat " " args)

let test_rename_args () =
  let p = parsed [ "a"; "b" ] in
  Alcotest.(check (list string)) "words" [ "a"; "b" ] p.names;
  let p = parsed [ "-s"; "x"; "foo" ] in
  Alcotest.(check (option string)) "session" (Some "x") p.session;
  Alcotest.(check (list string)) "positional after an option" [ "foo" ] p.names;
  check_string "positional not twice" "unrecognized arguments: b"
    (usage_error [ "a"; "-s"; "x"; "b" ]);
  check_string "missing value" "argument -s/--session: expected one argument"
    (usage_error [ "-s" ]);
  check_string "abbreviation" "ignored"
    (if (parsed [ "--cle" ]).clear then "ignored" else "");
  check_string "explicit argument of a flag"
    "argument --clear: ignored explicit argument 'x'"
    (usage_error [ "--clear=x" ]);
  Alcotest.(check (option string))
    "folder is an option" (Some "") (parsed [ "--folder"; "" ]).folder;
  Alcotest.(check bool)
    "help" true
    (Rename_args.parse [ "-x"; "--help" ] = Rename_args.Help);
  Alcotest.(check bool)
    "an error before help" true
    (match Rename_args.parse [ "--clear=x"; "-h" ] with
    | Usage_error _ -> true
    | _ -> false);
  check_string "unknown option" "unrecognized arguments: -x"
    (usage_error [ "-x" ]);
  Alcotest.(check (list string))
    "negative number" [ "-5" ] (parsed [ "-5" ]).names;
  Alcotest.(check (list string))
    "after --" [ "-x"; "--" ] (parsed [ "--"; "-x"; "--" ]).names

type rename_world = {
  mutable posts : string list;
  mutable out : string list;
  mutable err : string list;
  mutable reply : Mesh_local_http.outcome;
}

let rename_env
    ?(sessions =
      [
        Pty_host.
          {
            name = "alpha";
            pid = Some 7;
            cwd = None;
            attached = None;
            created = None;
          };
      ]) ?(token = Ok "tok\n") ?(host_ok = true) world : Rename_cli.env =
  {
    host =
      {
        request =
          (fun _ ->
            if host_ok then
              Ok
                (`List
                   (List.map
                      (fun (s : Pty_host.session) ->
                        `Assoc
                          [
                            ("name", `String s.name);
                            ("pid", `Int (Option.get s.pid));
                          ])
                      sessions))
            else Error (Pty_host.Unreachable "refused"));
      };
    getenv = (fun _ -> None);
    pid = 7;
    parent = (fun _ -> None);
    read_token = (fun () -> token);
    post =
      (fun ~token:_ ~body ->
        world.posts <- body :: world.posts;
        world.reply);
    port_error = (fun () -> None);
    out = (fun l -> world.out <- l :: world.out);
    err = (fun l -> world.err <- l :: world.err);
  }

let new_world () =
  { posts = []; out = []; err = []; reply = Mesh_local_http.Success "{}" }

let test_rename_flow () =
  let w = new_world () in
  check_int "rename" 0 (Rename_cli.run (rename_env w) [ "new"; "name" ]);
  Alcotest.(check (list string))
    "request"
    [ {|{"op": "rename", "id": "alpha", "label": "new name"}|} ]
    w.posts;
  Alcotest.(check (list string))
    "line"
    [ "alpha: \xe2\x80\x9cnew name\xe2\x80\x9d" ]
    w.out;
  let w = new_world () in
  check_int "folder then clear" 0
    (Rename_cli.run (rename_env w) [ "--folder"; " f "; "--clear" ]);
  Alcotest.(check (list string))
    "requests in order"
    [
      {|{"op": "folder-add", "name": "f"}|};
      {|{"op": "move", "id": "alpha", "folder": "f", "before": null}|};
      {|{"op": "rename", "id": "alpha", "label": ""}|};
    ]
    (List.rev w.posts);
  Alcotest.(check (list string))
    "lines"
    [ "alpha: folder \xe2\x80\x9cf\xe2\x80\x9d"; "alpha: default name" ]
    (List.rev w.out);
  let w = new_world () in
  check_int "no folder" 0 (Rename_cli.run (rename_env w) [ "--folder"; "  " ]);
  Alcotest.(check (list string))
    "only a move"
    [ {|{"op": "move", "id": "alpha", "folder": null, "before": null}|} ]
    w.posts;
  Alcotest.(check (list string)) "line" [ "alpha: no folder" ] w.out

let test_rename_failures () =
  let w = new_world () in
  check_int "usage" 2 (Rename_cli.run (rename_env w) []);
  Alcotest.(check (list string))
    "give a name"
    [
      "mesh-rename: error: give a name, --clear or --folder\n";
      Rename_args.usage;
    ]
    w.err;
  let w = new_world () in
  check_int "host away" 1 (Rename_cli.run (rename_env ~host_ok:false w) [ "x" ]);
  Alcotest.(check (list string))
    "message"
    [ "mesh-rename: ptyhost is not responding\n" ]
    w.err;
  let w = new_world () in
  check_int "not in a session" 1
    (Rename_cli.run (rename_env ~sessions:[] w) [ "x" ]);
  let w = new_world () in
  check_int "no token" 1
    (Rename_cli.run
       (rename_env
          ~token:(Error "[Errno 2] No such file or directory: '/c/token'") w)
       [ "x" ]);
  Alcotest.(check (list string))
    "text"
    [
      "mesh-rename: session-mesh token not found ([Errno 2] No such file or \
       directory: '/c/token'); is session-mesh installed for this user?\n";
    ]
    w.err;
  let w = new_world () in
  w.reply <-
    Mesh_local_http.Refused { status = 409; reason = "Conflict"; body = "" };
  check_int "refused" 1 (Rename_cli.run (rename_env w) [ "x" ]);
  Alcotest.(check (list string)) "reason" [ "mesh-rename : Conflict\n" ] w.err;
  let w = new_world () in
  w.reply <- Mesh_local_http.Success "not json";
  check_int "bad reply" 1 (Rename_cli.run (rename_env w) [ "x" ]);
  let w = new_world () in
  w.reply <- Mesh_local_http.No_answer "down";
  check_int "no answer" 1 (Rename_cli.run (rename_env w) [ "x" ]);
  Alcotest.(check (list string))
    "text"
    [ "mesh-rename: session-mesh is not responding (down)\n" ]
    w.err

(* ---- mesh-attach on an in-memory host ---- *)

type attach_world = {
  mutable requests : Yojson.Safe.t list;
  mutable lines : string list;
  mutable errors : string list;
  mutable attached : string list;
  mutable sessions : (string * int) list;
  mutable new_reply : Yojson.Safe.t;
}

let new_attach_world () =
  {
    requests = [];
    lines = [];
    errors = [];
    attached = [];
    sessions = [ ("alpha", 7) ];
    new_reply = `Assoc [ ("ok", `Bool true) ];
  }

let attach_env ?(tty = true) ?(token = Ok "m\n")
    ?(outcome = Attach_cli.Attached Attach_session.Detached) w : Attach_cli.env
    =
  {
    host =
      {
        request =
          (fun request ->
            w.requests <- request :: w.requests;
            match request with
            | `Assoc fields
              when List.assoc_opt "op" fields = Some (`String "list") ->
                Ok
                  (`List
                     (List.map
                        (fun (name, pid) ->
                          `Assoc
                            [
                              ("name", `String name);
                              ("pid", `Int pid);
                              ("cwd", `String "/hm/u/w");
                              ("attached", `Int 1);
                              ("created", `Float 1.);
                            ])
                        w.sessions))
            | _ -> Ok w.new_reply);
      };
    getenv = (fun _ -> None);
    pid = 99;
    parent = (fun pid -> if pid = 99 then Some 7 else None);
    hint = A.Systemd;
    home = "/hm/u";
    cwd = (fun () -> "/hm/u/proj");
    both_terminals = (fun () -> tty);
    organize = (fun () -> Organize_core.empty);
    read_token = (fun () -> token);
    fresh_nonce =
      (fun () ->
        Ok (Session_credentials.nonce_of_bytes (String.make 16 '\x02')));
    attach =
      (fun ~name ->
        w.attached <- name :: w.attached;
        outcome);
    out = (fun l -> w.lines <- l :: w.lines);
    err = (fun l -> w.errors <- l :: w.errors);
  }

let test_attach_flow () =
  let w = new_attach_world () in
  check_int "list" 0 (Attach_cli.run (attach_env w) [ "-l" ]);
  Alcotest.(check (list string))
    "line"
    [ "alpha                        ~/w  (1 attached)" ]
    w.lines;
  let w = new_attach_world () in
  w.sessions <- [ ("alpha", 7); ("beta", 8) ];
  check_int "attach" 0 (Attach_cli.run (attach_env w) [ "beta" ]);
  Alcotest.(check (list string)) "attached" [ "beta" ] w.attached;
  let w = new_attach_world () in
  check_int "own session" 1 (Attach_cli.run (attach_env w) [ "alpha" ]);
  Alcotest.(check (list string))
    "message"
    [
      "mesh-attach: \xe2\x80\x9calpha\xe2\x80\x9d is the session you are \
       already in";
    ]
    w.errors;
  let w = new_attach_world () in
  check_int "ghost" 1 (Attach_cli.run (attach_env w) [ "ghost" ]);
  Alcotest.(check (list string))
    "message"
    [ "mesh-attach: no session \xe2\x80\x9cghost\xe2\x80\x9d (mesh-attach -l)" ]
    w.errors;
  let w = new_attach_world () in
  check_int "pipes" 1 (Attach_cli.run (attach_env ~tty:false w) []);
  Alcotest.(check (list string))
    "message"
    [ "mesh-attach: run it in a terminal" ]
    w.errors;
  check_int "lost status" 3
    (Attach_cli.run
       (attach_env ~outcome:(Attach_cli.Attached Attach_session.Host_lost)
          (let w = new_attach_world () in
           w.sessions <- [ ("alpha", 7); ("b", 8) ];
           w))
       [ "b" ])

let test_attach_new () =
  let w = new_attach_world () in
  check_int "new" 0 (Attach_cli.run (attach_env w) []);
  Alcotest.(check (list string))
    "attached under the directory's name" [ "proj-term" ] w.attached;
  (match List.hd w.requests with
  | `Assoc fields ->
      check_string "op" "new"
        (match List.assoc "op" fields with `String s -> s | _ -> "");
      Alcotest.(check bool)
        "token and nonce" true
        (match (List.assoc "env" fields, List.assoc "meta" fields) with
        | ( `Assoc
              [
                ("MESH_SESSION", `String "proj-term");
                ("MESH_SESSION_TOKEN", `String t);
              ],
            `Assoc [ ("nonce", `String n) ] ) ->
            n = "02020202020202020202020202020202"
            && String.starts_with ~prefix:"ms1.proj-term.0202" t
        | _ -> false)
  | _ -> Alcotest.fail "request");
  let w = new_attach_world () in
  check_int "no token" 0 (Attach_cli.run (attach_env ~token:(Error "x") w) []);
  Alcotest.(check bool)
    "empty env" true
    (match List.hd w.requests with
    | `Assoc fields ->
        List.assoc "env" fields = `Assoc []
        && List.assoc "meta" fields = `Assoc []
    | _ -> false);
  let w = new_attach_world () in
  w.new_reply <-
    `Assoc [ ("ok", `Bool false); ("error", `String "Name already taken") ];
  check_int "no free name" 1 (Attach_cli.run (attach_env w) []);
  Alcotest.(check (list string))
    "message"
    [ "mesh-attach: no free name" ]
    w.errors;
  check_int "twenty attempts" 20
    (List.length
       (List.filter
          (function
            | `Assoc f -> List.assoc_opt "op" f = Some (`String "new")
            | _ -> false)
          w.requests));
  let w = new_attach_world () in
  w.new_reply <- `Assoc [ ("ok", `Bool false); ("error", `String "No space") ];
  check_int "refused" 1 (Attach_cli.run (attach_env w) []);
  Alcotest.(check (list string)) "message" [ "mesh-attach: No space" ] w.errors

(* ---- mesh-event ---- *)

type event_world = {
  mutable posted : (float * string * string) list;
  mutable printed : string list;
  mutable stderr_lines : string list;
  mutable stdin_reads : int;
}

let event_env ?(token = Some "tok") ?(stdin = "") ?(vars = []) w : Event_cli.env
    =
  {
    getenv =
      (fun name ->
        if name = "MESH_SESSION_TOKEN" then token else List.assoc_opt name vars);
    read_stdin =
      (fun ~max ->
        w.stdin_reads <- w.stdin_reads + 1;
        String.sub stdin 0 (min max (String.length stdin)));
    print = (fun l -> w.printed <- l :: w.printed);
    eprint = (fun l -> w.stderr_lines <- l :: w.stderr_lines);
    now = (fun () -> 1790000000.25);
    monotonic = (fun () -> 100.);
    post =
      (fun ~timeout ~port:_ ~token ~body ->
        w.posted <- (timeout, token, body) :: w.posted);
  }

let new_event_world () =
  { posted = []; printed = []; stderr_lines = []; stdin_reads = 0 }

let test_event_flow () =
  let w = new_event_world () in
  Event_cli.run
    (event_env ~stdin:{|{"hook_event_name":"UserPromptSubmit","prompt_id":"p"}|}
       w)
    [ "claude" ];
  (match w.posted with
  | [ (timeout, token, body) ] ->
      Alcotest.(check bool)
        "the remaining budget" true
        (abs_float (timeout -. 1.9) < 1e-9);
      check_string "token" "tok" token;
      check_string "body"
        {|{"type":"working","at":1790000000.25,"detail":{"source":"claude","hook":"UserPromptSubmit"},"id":"UserPromptSubmit:p"}|}
        body
  | _ -> Alcotest.fail "one post");
  let w = new_event_world () in
  Event_cli.run (event_env ~token:None w) [ "claude" ];
  check_int "no token, no read" 0 w.stdin_reads;
  check_int "no token, no post" 0 (List.length w.posted);
  Alcotest.(check (list string)) "no token, no output" [] w.printed;
  Alcotest.(check (list string)) "no token, no error" [] w.stderr_lines;
  let w = new_event_world () in
  Event_cli.run (event_env ~token:None ~stdin:"{}" w) [ "agy"; "Stop" ];
  Alcotest.(check (list string))
    "agy answers before the token"
    [ {|{"decision":"allow"}|} ]
    w.printed;
  check_int "and reads" 1 w.stdin_reads;
  let w = new_event_world () in
  Event_cli.run (event_env ~stdin:"{}" w) [ "agy"; "PreInvocation" ];
  Alcotest.(check (list string)) "other agy hooks" [ "{}" ] w.printed;
  Alcotest.(check bool) "an event" true (List.length w.posted = 1);
  let w = new_event_world () in
  Event_cli.run
    (event_env
       ~vars:[ ("MESH_PORT", "nope"); ("MESH_EVENT_DEBUG", "1") ]
       ~stdin:{|{"hook_event_name":"Stop","background_tasks":[]}|} w)
    [ "claude" ];
  Alcotest.(check (list string))
    "debug"
    [ "mesh-event: MESH_PORT must be a port number between 1 and 65535" ]
    w.stderr_lines;
  let w = new_event_world () in
  Event_cli.run
    (event_env
       ~vars:[ ("MESH_PORT", "nope") ]
       ~stdin:{|{"hook_event_name":"Stop","background_tasks":[]}|} w)
    [ "claude" ];
  Alcotest.(check (list string)) "silent" [] w.stderr_lines

let test_event_budget () =
  let run after_decode =
    let w = new_event_world () in
    let time = ref 100. in
    let env =
      event_env ~stdin:{|{"hook_event_name":"Stop","background_tasks":[]}|} w
    in
    let read_stdin ~max =
      time := after_decode;
      env.read_stdin ~max
    in
    Event_cli.run
      { env with monotonic = (fun () -> !time); read_stdin }
      [ "claude" ];
    w.posted
  in
  (match run 101.25 with
  | [ (timeout, _, _) ] ->
      Alcotest.(check (float 1e-9))
        "time left after reading the hook" 0.65 timeout
  | _ -> Alcotest.fail "expected one post within the deadline");
  check_int "nothing sent once the deadline is exhausted" 0
    (List.length (run 102.))

let test_event_main_agent () =
  let at = 1. in
  let claude hook extra =
    E.claude (Some (`Assoc (("hook_event_name", `String hook) :: extra))) ~at
  in
  let bash = [ ("tool_name", `String "Bash") ] in
  let question = [ ("tool_name", `String "AskUserQuestion") ] in
  List.iter
    (fun (label, hook, fields, expected) ->
      Alcotest.(check (option string))
        label expected
        (Option.map (fun e -> E.kind_to_wire e.E.kind) (claude hook fields)))
    [
      ("prompt", "UserPromptSubmit", [], Some "working");
      ("before Bash", "PreToolUse", bash, Some "working");
      ("before question", "PreToolUse", question, None);
      ("permission", "PermissionRequest", bash, Some "waiting_permission");
      ("question", "PermissionRequest", question, Some "waiting_question");
      ("after question", "PostToolUse", question, Some "working");
      ("stop", "Stop", [ ("background_tasks", `List []) ], Some "done");
      ( "stop with a background task",
        "Stop",
        [ ("background_tasks", `List [ `Assoc [] ]) ],
        None );
      ("stop failure", "StopFailure", [], Some "error");
      ("subagent", "PreToolUse", ("agent_id", `String "subagent") :: bash, None);
    ];
  let detail label expected = function
    | Some event ->
        Alcotest.(check (list (pair string string)))
          label expected
          (E.Detail.fields event.E.detail)
    | None -> Alcotest.fail (label ^ ": no event")
  in
  detail "Claude only includes hook facts"
    [
      ("source", "claude");
      ("hook", "PreToolUse");
      ("tool", "Bash");
      ("tool_use_id", "toolu_PLACEHOLDER");
    ]
    (claude "PreToolUse"
       (bash
       @ [
           ("tool_use_id", `String "toolu_PLACEHOLDER");
           ( "tool_input",
             `Assoc
               [
                 ("command", `String "touch other.txt");
                 ("description", `String "DESCRIPTION");
               ] );
         ]));
  let codex =
    E.codex
      (Some
         (`Assoc
            [
              ("type", `String "agent-turn-complete");
              ("thread-id", `String "THREAD-ID");
              ("input-messages", `List [ `String "PROMPT" ]);
              ("last-assistant-message", `String "REPLY");
            ]))
      ~at
  in
  Alcotest.(check (option string))
    "Codex turn completed" (Some "done")
    (Option.map (fun e -> E.kind_to_wire e.E.kind) codex);
  detail "Codex only includes hook facts"
    [
      ("source", "codex");
      ("hook", "agent-turn-complete");
      ("thread_id", "THREAD-ID");
    ]
    codex

let test_event_detail () =
  let long = String.concat "" (List.init 300 (fun _ -> "\xf0\x9f\x98\x80")) in
  let detail =
    match
      E.claude
        (Some
           (`Assoc
              [
                ("hook_event_name", `String "PreToolUse");
                ("tool_name", `String long);
                ("tool_use_id", `String long);
              ]))
        ~at:1.
    with
    | Some event -> event.detail
    | None -> Alcotest.fail "no event for the long tool fields"
  in
  let fields = E.Detail.fields detail in
  Alcotest.(check bool)
    "within the limit" true
    (E.Detail.encoded_size detail <= 2048);
  Alcotest.(check bool)
    "the longest, then the larger key, is trimmed" true
    (let len k = String.length (List.assoc k fields) in
     abs (len "tool_use_id" - len "tool") <= 4);
  Alcotest.(check bool)
    "nothing to trim" true
    (E.Detail.fields (E.Detail.make [ ("a", "b") ]) = [ ("a", "b") ]);
  Alcotest.(check bool)
    "the commands" true
    (E.command_of_args [ "codex"; "a"; "{}" ] = E.Codex "{}"
    && E.command_of_args [ "agy" ] = E.Unknown
    && E.command_of_args [ "copilot"; "agentStop" ] = E.Copilot "agentStop"
    && E.command_of_args [] = E.Unknown)

(* The Copilot hook helper: an error that is not recoverable is reported, a recoverable one (or one
   that does not say) is not; a conversation that is not a UUID is left out of the event. *)
let test_event_copilot () =
  let sid = "11111111-2222-4333-8444-555555555555" in
  let kind recoverable =
    Option.map
      (fun e -> E.kind_to_wire e.E.kind)
      (E.copilot ~hook:"errorOccurred"
         (Some (`Assoc [ ("recoverable", recoverable); ("sessionId", `String sid) ]))
         ~at:1.)
  in
  Alcotest.(check (list (option string)))
    "errors" [ None; Some "error"; None ]
    [ kind (`Bool true); kind (`Bool false); kind `Null ];
  let session id =
    match E.copilot ~hook:"agentStop" (Some (`Assoc [ ("sessionId", `String id) ])) ~at:1. with
    | Some e -> List.assoc_opt "session" (E.Detail.fields e.E.detail)
    | None -> Alcotest.fail "agentStop is an event"
  in
  Alcotest.(check (option string)) "a UUID" (Some sid) (session sid);
  Alcotest.(check (option string)) "not a UUID" None (session "not-a-uuid-but-long-enough")

let test_event_decode () =
  let valid = {|{"a":1}|} in
  let some t = Event_cli.decode_hook t <> None in
  Alcotest.(check bool) "plain" true (some valid);
  Alcotest.(check bool) "BOM" true (some ("\xef\xbb\xbf" ^ valid));
  Alcotest.(check bool)
    "two BOMs" false
    (some ("\xef\xbb\xbf\xef\xbb\xbf" ^ valid));
  Alcotest.(check bool) "UTF-16 LE with BOM" true (some "\xff\xfe{\x00}\x00");
  Alcotest.(check bool) "UTF-16 BE without BOM" true (some "\x00{\x00}");
  Alcotest.(check bool) "UTF-32 LE" true (some "{\x00\x00\x00}\x00\x00\x00");
  Alcotest.(check bool) "odd UTF-16" false (some "\xff\xfe{\x00}");
  Alcotest.(check bool) "invalid UTF-8" false (some "{\"a\":\"\xff\"}");
  Alcotest.(check bool) "comment" false (some {|{"a":1 /* x */}|});
  Alcotest.(check bool) "empty" false (some "")

(* A host whose listen queue is full: a blocking AF_UNIX connect would wait for
   it forever on Linux. The request deadline must also bound the connect. *)
let test_connect_full_backlog () =
  let dir = Filename.temp_dir "pty-connect" "" in
  let socket = Filename.concat dir "s" in
  let server = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Unix.bind server (Unix.ADDR_UNIX socket);
  Unix.listen server 0;
  let rec fill held n =
    if n = 0 then held
    else
      let fd = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
      Unix.set_nonblock fd;
      match Unix.connect fd (Unix.ADDR_UNIX socket) with
      | () -> fill (fd :: held) (n - 1)
      | exception Unix.Unix_error _ ->
          Unix.close fd;
          held
  in
  let held = fill [] 64 in
  let started = Unix.gettimeofday () in
  let result =
    (Pty_host.connect_unix ~socket).request (`Assoc [ ("op", `String "list") ])
  in
  let elapsed = Unix.gettimeofday () -. started in
  List.iter Unix.close (server :: held);
  Sys.remove socket;
  Unix.rmdir dir;
  (match result with
  | Error (Pty_host.Unreachable _) -> ()
  | Ok _ -> Alcotest.fail "a full listen queue answered"
  | Error (Pty_host.Protocol m) -> Alcotest.fail ("not unreachable: " ^ m));
  Alcotest.(check bool) "within the request timeout" true (elapsed < 8.)

let () =
  Alcotest.run "session_cli"
    [
      ( "mesh-attach",
        [
          Alcotest.test_case "commands" `Quick test_attach_commands;
          Alcotest.test_case "names" `Quick test_names;
          Alcotest.test_case "list lines" `Quick test_list_line;
          Alcotest.test_case "start hints" `Quick test_hints;
          Alcotest.test_case "reset modes" `Quick test_reset_modes;
          Alcotest.test_case "frames" `Quick test_frames;
          Alcotest.test_case "session token" `Quick test_credentials;
          Alcotest.test_case "ancestry" `Quick test_current_session;
          Alcotest.test_case "ancestry with a non-UTF-8 command" `Quick
            test_ancestry_with_non_utf8_command;
          Alcotest.test_case "flow" `Quick test_attach_flow;
          Alcotest.test_case "new session" `Quick test_attach_new;
          Alcotest.test_case "connect to a full listen queue" `Slow
            test_connect_full_backlog;
        ] );
      ( "mesh-rename",
        [
          Alcotest.test_case "argparse" `Quick test_rename_args;
          Alcotest.test_case "flow" `Quick test_rename_flow;
          Alcotest.test_case "failures" `Quick test_rename_failures;
        ] );
      ( "mesh-event",
        [
          Alcotest.test_case "flow" `Quick test_event_flow;
          Alcotest.test_case "main agent events" `Quick test_event_main_agent;
          Alcotest.test_case "total budget" `Quick test_event_budget;
          Alcotest.test_case "detail" `Quick test_event_detail;
          Alcotest.test_case "copilot" `Quick test_event_copilot;
          Alcotest.test_case "decoding" `Quick test_event_decode;
        ] );
    ]
