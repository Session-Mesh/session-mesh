(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)
open Work_read_runner
module U = Yojson.Safe.Util

let register ?(id = 'a') ?file repo =
  let git = Filename.concat repo.wl_home ".git" in
  if not (Sys.file_exists git) then Unix.mkdir git 0o700;
  let root = Unix.stat repo.wl_home and gitstat = Unix.stat git in
  let file = Option.value file ~default:(Filename.concat repo.home "instance.json") in
  let s x = `String (string_of_int x) in
  let value =
    `Assoc
      [
        ("version", `Int 1);
        ("instance_id", `String (String.make 64 id));
        ("root_dev", s root.st_dev);
        ("root_ino", s root.st_ino);
        ("git_dev", s gitstat.st_dev);
        ("git_ino", s gitstat.st_ino);
      ]
  in
  write_file file (Yojson.Safe.to_string value);
  Unix.chmod file 0o600;
  file

let resolve ?(project = "P-5e6f") ?(product = "relay") repo file =
  run
    ~env:[ ("MESH_WORK_INSTANCE_REGISTRATION", file) ]
    repo
    [ "attachment-context"; "--project"; project; "--product"; product ]

let canonical () =
  let repo = copy_fixture () in
  let registration = register repo in
  let before = tree_state repo.wl_home in
  let reply = resolve repo registration in
  Alcotest.(check int) "accepted" 0 reply.code;
  let doc = json reply in
  Alcotest.(check string)
    "canonical" "P-5e6f"
    U.(to_string (member "project_id" doc));
  Alcotest.(check string)
    "product" "relay"
    U.(to_string (member "product_id" doc));
  Alcotest.(check string)
    "operator identity" (String.make 64 'a')
    U.(to_string (member "instance_id" doc));
  Alcotest.(check bool)
    "no tracker writes" true
    (before = tree_state repo.wl_home);
  Alcotest.(check bool)
    "no path in output" false
    (String.contains reply.out '/')

let absent () =
  let repo = copy_fixture () in
  Alcotest.(check bool)
    "unregistered refuses" true
    ((resolve repo "/nonexistent").code <> 0)

let request_form () =
  let repo = copy_fixture () in
  let file = register repo in
  let reply =
    run
      ~env:[ ("MESH_WORK_INSTANCE_REGISTRATION", file) ]
      ~input:
        {|{"op":"attachment-context","args":{"project":"P-5e6f","product":"relay"}}|}
      repo [ "--request" ]
  in
  Alcotest.(check int) "accepted" 0 reply.code;
  Alcotest.(check string)
    "command" "attachment-context"
    U.(to_string (member "command" (json reply)));
  let malformed =
    run
      ~env:[ ("MESH_WORK_INSTANCE_REGISTRATION", file) ]
      ~input:{|{"op":"attachment-context","args":{"project":"P-5e6f"}}|} repo
      [ "--request" ]
  in
  Alcotest.(check bool) "both identifiers required" true (malformed.code <> 0)

let exact () =
  let repo = copy_fixture () in
  let file = register repo in
  List.iter
    (fun result ->
      Alcotest.(check bool)
        "foreign/missing/prefix refused" true (result.code <> 0))
    [
      resolve ~product:"gateway" repo file;
      resolve ~project:"P-ffff" repo file;
      resolve ~project:"P-5e" repo file;
    ];
  append_events repo
    [
      {|{"ts":"2026-11-12T00:00:00Z","task":"P-aabb","type":"project_created","title":"First delivery","product":"gateway","category":"platform"}|};
    ];
  Alcotest.(check bool)
    "homonym never selects another project" true
    ((resolve ~project:"P-aabb" repo file).code <> 0)

let replacement () =
  let repo = copy_fixture () in
  let file = register repo in
  let clone = copy_fixture () in
  Unix.mkdir (Filename.concat clone.wl_home ".git") 0o700;
  Alcotest.(check bool)
    "clone cannot reuse registration" true
    ((resolve clone file).code <> 0);
  Unix.rename
    (Filename.concat repo.wl_home ".git")
    (Filename.concat repo.wl_home ".git-old");
  Unix.mkdir (Filename.concat repo.wl_home ".git") 0o700;
  Alcotest.(check bool)
    "repository object replacement refuses" true
    ((resolve repo file).code <> 0)

let unsafe () =
  let repo = copy_fixture () in
  let file = register repo in
  Unix.chmod file 0o644;
  Alcotest.(check bool)
    "public registration refuses" true
    ((resolve repo file).code <> 0);
  Unix.chmod file 0o600;
  let link = Filename.concat repo.home "symlink" in
  Unix.symlink file link;
  Alcotest.(check bool)
    "symlink registration refuses" true
    ((resolve repo link).code <> 0)

let outside_tracker () =
  let repo = copy_fixture () in
  let file = Filename.concat repo.wl_home "instance.json" in
  ignore (register ~file repo);
  Alcotest.(check bool) "inside tracker refuses" true ((resolve repo file).code <> 0);
  let parent_link = Filename.concat repo.home "tracker-link" in
  Unix.symlink repo.wl_home parent_link;
  Alcotest.(check bool) "parent symlink into tracker refuses" true
    ((resolve repo (Filename.concat parent_link "instance.json")).code <> 0)

let symlink_root () =
  let repo = copy_fixture () in
  let file = register repo in
  let link = Filename.concat repo.home "tracker-link" in
  Unix.symlink repo.wl_home link;
  let reply =
    run ~env:[ ("WL_HOME", link); ("MESH_WORK_INSTANCE_REGISTRATION", file) ]
      repo [ "attachment-context"; "--project"; "P-5e6f"; "--product"; "relay" ]
  in
  Alcotest.(check int) "resolved tracker root accepted" 0 reply.code

let replacement_during_read () =
  let repo = copy_fixture () in
  let file = register repo in
  let before =
    match Work_read.Wr_attachment.registration
            ~getenv:(fun key -> if key = "MESH_WORK_INSTANCE_REGISTRATION" then Some file else None)
            repo.wl_home with
    | Ok value -> value
    | Error _ -> Alcotest.fail "initial registration"
  in
  let ctx = Mesh_worklog.Ctx.make ~root:repo.wl_home ~commit:false () in
  let loaded =
    match Work_read.Wr_load.load_ctx ctx with
    | Ok value -> value
    | Error _ -> Alcotest.fail "initial snapshot"
  in
  let old = repo.wl_home ^ "-old" in
  Unix.rename repo.wl_home old;
  let replacement = copy_fixture () in
  Unix.mkdir (Filename.concat replacement.wl_home ".git") 0o700;
  Unix.rename replacement.wl_home repo.wl_home;
  ignore (register ~id:'b' ~file repo);
  Alcotest.(check bool) "old snapshot cannot pair with new instance" true
    (match Work_read.Wr_attachment.resolve
             ~getenv:(fun key -> if key = "MESH_WORK_INSTANCE_REGISTRATION" then Some file else None)
             loaded before "P-5e6f" "relay" with
     | Error _ -> true | Ok _ -> false)

let tests =
  List.map
    (fun (name, test) -> Alcotest.test_case name `Quick test)
    [
      ("canonical read-only context", canonical);
      ("unregistered", absent);
      ("request form", request_form);
      ("exact product/project", exact);
      ("clone and replacement", replacement);
      ("unsafe registration", unsafe);
      ("registration outside tracker", outside_tracker);
      ("symlinked tracker root", symlink_root);
      ("replacement during snapshot", replacement_during_read);
    ]
