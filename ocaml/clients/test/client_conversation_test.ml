(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let rec remove path =
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Array.iter (fun name -> remove (Filename.concat path name)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path

let with_directory f =
  let root = Filename.temp_file "mesh-client-conversation-" "" in
  Sys.remove root;
  Unix.mkdir root 0o700;
  Fun.protect ~finally:(fun () -> remove root) (fun () -> f root)

let rec directory path =
  if not (Sys.file_exists path) then (directory (Filename.dirname path); Unix.mkdir path 0o700)
let write path text =
  directory (Filename.dirname path);
  Out_channel.with_open_bin path (fun channel -> output_string channel text)
let sid = "01234567-89ab-cdef-0123-456789abcdef"
let roots key path = `Assoc [ "roots", `Assoc [ key, `String path ] ]

let configuration_accounts () = with_directory @@ fun root ->
  List.iter (fun (agent, relative) ->
    let module Client = (val Option.get (Client_registry.named Mesh_clients.registry agent)) in
    let selected = Filename.concat root (agent ^ "-selected") in
    let ambient = Filename.concat root (agent ^ "-ambient") in
    write (Filename.concat ambient relative) "";
    let context path = Result.get_ok (Client.Conversation.context ~home:root ~environ:[] (roots "config" path)) in
    Alcotest.(check bool) "ambient transcript is not borrowed" false
      (Client.Conversation.exists (context selected) ~sid);
    write (Filename.concat selected relative) "";
    Alcotest.(check bool) "exact selected transcript found" true
      (Client.Conversation.exists (context selected) ~sid);
    Alcotest.(check bool) "missing conversation stays missing" false
      (Client.Conversation.exists (context selected) ~sid:"another");
    Alcotest.(check bool) "missing root remains an error" true
      (match Client.Conversation.context ~home:root ~environ:[] `Null with
       | Error (Client_conversation.Missing_root "config") -> true | _ -> false))
    [ "claude", "projects/work/" ^ sid ^ ".jsonl";
      "codex", "sessions/2026/12/14/rollout-test-" ^ sid ^ ".jsonl" ]

let pi_confinement () = with_directory @@ fun root ->
  let module Conversation = Mesh_clients.Pi.Conversation in
  let history = Filename.concat root "history" and outside = Filename.concat root "outside.jsonl" in
  let header = Printf.sprintf {|{"type":"session","version":3,"id":%S,"cwd":"/work"}|} sid ^ "\n" in
  write outside header;
  directory history;
  Unix.symlink outside (Filename.concat history "escape.jsonl");
  let context = Result.get_ok (Conversation.context ~home:root
      ~environ:[ "PI_CODING_AGENT_DIR", root ] (roots "history" history)) in
  Alcotest.(check bool) "link outside selected history is refused" false (Conversation.exists context ~sid);
  write (Filename.concat history "one.jsonl") header;
  Alcotest.(check bool) "one exact transcript" true (Conversation.exists context ~sid);
  write (Filename.concat history "two.jsonl") header;
  Alcotest.(check bool) "duplicate identity is refused" false (Conversation.exists context ~sid);
  Alcotest.(check bool) "missing Pi history refused" true
    (match Conversation.context ~home:root ~environ:[] (roots "config" root) with
     | Error (Client_conversation.Missing_root "history") -> true | _ -> false)

let create_opencode base =
  let path = Filename.concat base "opencode/opencode.db" in
  directory (Filename.dirname path);
  let db = Sqlite3.db_open path in
  Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) @@ fun () ->
  List.iter (fun sql ->
    if Sqlite3.exec db sql <> Sqlite3.Rc.OK then Alcotest.fail "fixture database setup failed")
    [ "CREATE TABLE session_v2 (id TEXT)";
      "INSERT INTO session_v2 VALUES ('ses_owned123456')" ]

let opencode_profile () = with_directory @@ fun root ->
  let module Conversation = Mesh_clients.Opencode.Conversation in
  let selected = Filename.concat root "selected" and ambient = Filename.concat root "ambient" in
  create_opencode ambient;
  let json = `Assoc [ "env", `Assoc [ "XDG_DATA_HOME", `String selected ]; "unset", `List [] ] in
  let context = Result.get_ok (Conversation.context ~home:root
      ~environ:[ "XDG_DATA_HOME", ambient ] json) in
  Alcotest.(check bool) "ambient database cannot satisfy target profile" false
    (Conversation.exists context ~sid:"ses_owned123456");
  create_opencode selected;
  Alcotest.(check bool) "profile database is used" true (Conversation.exists context ~sid:"ses_owned123456");
  Alcotest.(check bool) "missing profile is refused before filesystem lookup" true
    (match Conversation.context ~home:root ~environ:[] `Null with
     | Error Client_conversation.Invalid_profile -> true | _ -> false)

let () = Alcotest.run "client conversations" [ "account roots", [
  "Claude and Codex bound roots", `Quick, configuration_accounts;
  "Pi confinement and duplicates", `Quick, pi_confinement;
  "OpenCode selected environment", `Quick, opencode_profile;
] ]
