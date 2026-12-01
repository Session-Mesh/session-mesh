(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The SQLite reads of the History index on real SQLite fixtures. The
   comparison with history.py is tests/history-sqlite-differential.test.ts. *)

module S = Mesh_history_sqlite
module O = Mesh_history_opencode

let scratch () =
  let d = Filename.temp_file "hist-sqlite" "" in
  Sys.remove d;
  Unix.mkdir d 0o700;
  d

let rec mkdir_p d =
  if not (Sys.file_exists d) then (
    mkdir_p (Filename.dirname d);
    Unix.mkdir d 0o700)

let make_db path sql =
  mkdir_p (Filename.dirname path);
  let db = Sqlite3.db_open path in
  (match Sqlite3.exec db sql with
  | Sqlite3.Rc.OK -> ()
  | rc -> Alcotest.failf "fixture: %s (%s)" (Sqlite3.Rc.to_string rc) (Sqlite3.errmsg db));
  ignore (Sqlite3.db_close db)

let v1_sql =
  {|CREATE TABLE session (id TEXT, directory TEXT, title TEXT, version TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
INSERT INTO session VALUES ('ses_root0000001', '/w', 'Fix the build', '1.2', 1700000000000, 1700000100000, NULL);
INSERT INTO session VALUES ('ses_child000001', '/w', 'Child session - x', '1.2', 1700000000000, 1700000100000, 'ses_root0000001');
INSERT INTO session VALUES ('bad id', '/w', 't', '1', 1, 2, NULL);
CREATE TABLE message (id TEXT, session_id TEXT, data TEXT);
INSERT INTO message VALUES ('m1', 'ses_root0000001', '{"role":"user"}');
INSERT INTO message VALUES ('m2', 'ses_root0000001', '{"role":"assistant","modelID":"oc-m","tokens":{"input":5,"output":3,"reasoning":1,"cache":{"read":2,"write":1}}}');
CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
INSERT INTO part VALUES ('p2', 'm1', 'ses_root0000001', 2, '{"type":"text","text":"second Needle"}');
INSERT INTO part VALUES ('p1', 'm1', 'ses_root0000001', 1, '{"type":"text","text":"first part"}');
INSERT INTO part VALUES ('p3', 'm2', 'ses_root0000001', 1, '{"type":"text","text":"the answer"}');
INSERT INTO part VALUES ('p4', 'm2', 'ses_root0000001', 2, '{"type":"tool","text":"no"}');|}

let v2_sql =
  {|CREATE TABLE session_v2 (id TEXT, directory TEXT, title TEXT, time_updated INTEGER);
INSERT INTO session_v2 VALUES ('ses_v2aaaaaaaa1', '/v', 'New session - 2026', 1700000200000);
CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, data TEXT);
INSERT INTO session_message VALUES ('a', 'ses_v2aaaaaaaa1', 'user', '{"type":"text","text":"v2 prompt"}');
INSERT INTO session_message VALUES ('b', 'ses_v2aaaaaaaa1', 'assistant', '{"content":[{"type":"text","text":"v2 answer"},{"type":"reasoning","text":"x"}]}');|}

let env home k =
  match k with
  | "HOME" -> Some home
  | _ -> None

let store home : (module O.STORE) = S.opencode_store ~getenv:(env home)

let path () =
  let g l k = List.assoc_opt k l in
  Alcotest.(check string)
    "default" "/h/.local/share/opencode/opencode.db"
    (S.opencode_path ~getenv:(g [ ("HOME", "/h") ]));
  Alcotest.(check string)
    "xdg" "/x/opencode/opencode.db"
    (S.opencode_path ~getenv:(g [ ("HOME", "/h"); ("XDG_DATA_HOME", "/x") ]));
  Alcotest.(check string)
    "empty xdg" "/h/.local/share/opencode/opencode.db"
    (S.opencode_path ~getenv:(g [ ("HOME", "/h"); ("XDG_DATA_HOME", "") ]));
  Alcotest.(check string)
    "named relative" "/x/opencode/other.db"
    (S.opencode_path ~getenv:(g [ ("XDG_DATA_HOME", "/x"); ("OPENCODE_DB", "other.db") ]));
  Alcotest.(check string)
    "named absolute" "/abs/o.db"
    (S.opencode_path ~getenv:(g [ ("XDG_DATA_HOME", "/x"); ("OPENCODE_DB", "/abs/o.db") ]));
  Alcotest.(check string)
    "memory" "/x/opencode/opencode.db"
    (S.opencode_path ~getenv:(g [ ("XDG_DATA_HOME", "/x"); ("OPENCODE_DB", ":memory:") ]))

let text () =
  Alcotest.(check string) "quote" "/a%20b/%C3%A9%3F%23~_.-" (S.uri_quote "/a b/\xc3\xa9?#~_.-");
  let f x = S.py_str (Sqlite3.Data.FLOAT x) in
  List.iter
    (fun (x, e) -> Alcotest.(check string) e e (f x))
    [
      (1.0, "1.0"); (0.1, "0.1"); (1e16, "1e+16"); (1234567.5, "1234567.5"); (1e-5, "1e-05");
      (0.0001, "0.0001"); (-2.5, "-2.5"); (123456789012345680.0, "1.2345678901234568e+17");
    ];
  Alcotest.(check string) "int" "42" (S.py_str (Sqlite3.Data.INT 42L));
  Alcotest.(check string) "null" "None" (S.py_str Sqlite3.Data.NULL);
  Alcotest.(check string) "bytes" {|b"a'\x00"|} (S.py_str (Sqlite3.Data.BLOB "a'\000"))

let v1 () =
  let home = scratch () in
  make_db (home ^ "/.local/share/opencode/opencode.db") v1_sql;
  let (module St) = store home in
  Alcotest.(check bool) "exists" true (St.file_exists ());
  let con = Option.get (St.open_ ()) in
  Fun.protect ~finally:(fun () -> St.close con) @@ fun () ->
  Alcotest.(check bool) "no v2 table" true (St.session_rows con O.Session_v2 = None);
  let rows = Option.get (St.session_rows con O.Session_v1) in
  Alcotest.(check int) "roots only (the regex is the reader's)" 2 (List.length rows);
  Alcotest.(check bool) "message table" true (St.has_table con ~kind:Mesh_history_state.V1);
  Alcotest.(check bool) "no session_message" false (St.has_table con ~kind:Mesh_history_state.V2);
  Alcotest.(check bool) "v1 conversation" false (St.has_session_messages con ~sid:"ses_root0000001");
  let ms = St.messages con ~kind:Mesh_history_state.V1 ~sid:"ses_root0000001" ~after:0 ~upto:None in
  Alcotest.(check (list string)) "ids" [ "m1"; "m2" ] (List.map (fun (m : O.raw_message) -> m.id) ms);
  let m1 = List.hd ms in
  Alcotest.(check int) "parts by time" 2 (List.length (m1.parts ()));
  Alcotest.(check string) "first part first" {|{"type":"text","text":"first part"}|}
    (List.hd (m1.parts ()));
  let upto = St.messages con ~kind:Mesh_history_state.V1 ~sid:"ses_root0000001" ~after:0 ~upto:(Some m1.rowid) in
  Alcotest.(check int) "upto" 1 (List.length upto);
  Alcotest.(check (option string)) "row id" (Some "m2")
    (St.row_id con ~kind:Mesh_history_state.V1 ~sid:"ses_root0000001" ~rowid:(List.nth ms 1).rowid);
  Alcotest.(check (option string)) "no row" None
    (St.row_id con ~kind:Mesh_history_state.V1 ~sid:"ses_root0000001" ~rowid:999);
  Alcotest.(check int) "count" 2
    (St.count_upto con ~kind:Mesh_history_state.V1 ~sid:"ses_root0000001" ~rowid:(List.nth ms 1).rowid);
  Alcotest.(check (list string)) "search, case-insensitive, missing tables skipped"
    [ "ses_root0000001" ] (St.search con "NEEDLE" ~cancelled:(fun () -> false));
  Alcotest.(check (list string)) "title search" [ "ses_child000001" ]
    (St.search con "Session" ~cancelled:(fun () -> false));
  Alcotest.(check (list string)) "cancelled" [] (St.search con "needle" ~cancelled:(fun () -> true))

let v2 () =
  let home = scratch () in
  make_db (home ^ "/.local/share/opencode/opencode.db") v2_sql;
  let (module St) = store home in
  let con = Option.get (St.open_ ()) in
  Fun.protect ~finally:(fun () -> St.close con) @@ fun () ->
  let rows = Option.get (St.session_rows con O.Session_v2) in
  (match rows with
  | [ [ O.Text _; O.Text "/v"; O.Text _; O.Null; O.Null; O.Int _ ] ] -> ()
  | _ -> Alcotest.fail "missing columns are NULL");
  Alcotest.(check bool) "v1 table absent" true (St.session_rows con O.Session_v1 = None);
  Alcotest.(check bool) "v2 conversation" true (St.has_session_messages con ~sid:"ses_v2aaaaaaaa1");
  let ms = St.messages con ~kind:Mesh_history_state.V2 ~sid:"ses_v2aaaaaaaa1" ~after:0 ~upto:None in
  Alcotest.(check (list (option string))) "types" [ Some "user"; Some "assistant" ]
    (List.map (fun (m : O.raw_message) -> m.typ) ms);
  Alcotest.(check (list string)) "search" [ "ses_v2aaaaaaaa1" ] (St.search con "V2 ANSWER" ~cancelled:(fun () -> false))

let absent () =
  let home = scratch () in
  let (module St) = store home in
  Alcotest.(check bool) "no file" false (St.file_exists ());
  Alcotest.(check bool) "not opened" true (St.open_ () = None);
  (* a file that is not a database: opened, then every read fails *)
  mkdir_p (home ^ "/.local/share/opencode");
  Out_channel.with_open_bin (home ^ "/.local/share/opencode/opencode.db") (fun oc ->
      output_string oc (String.make 4096 'x'));
  let con = Option.get (St.open_ ()) in
  Fun.protect ~finally:(fun () -> St.close con) @@ fun () ->
  (match St.session_rows con O.Session_v1 with
  | exception O.Sql_error -> ()
  | _ -> Alcotest.fail "a corrupt store raises Sql_error");
  Alcotest.(check (list string)) "search answers nothing" [] (St.search con "x" ~cancelled:(fun () -> false))

let titles () =
  let home = scratch () in
  let db = home ^ "/state_5.sqlite" in
  make_db db
    {|CREATE TABLE threads (id, title);
INSERT INTO threads VALUES ('t1', 'One'), (2, 'Two'), ('t3', ''), ('t4', NULL), ('t5', 0), ('t6', 1.5);|};
  (match S.codex_titles ~db with
  | Ok rows ->
      Alcotest.(check (list (pair string string)))
        "rows" [ ("t1", "One"); ("2", "Two"); ("t6", "1.5") ] rows
  | Error () -> Alcotest.fail "readable");
  Alcotest.(check bool) "missing" true (S.codex_titles ~db:(home ^ "/none.sqlite") = Error ());
  make_db (home ^ "/state_6.sqlite") "CREATE TABLE other (x);";
  Alcotest.(check bool) "no table" true (S.codex_titles ~db:(home ^ "/state_6.sqlite") = Error ())

let index () =
  let home = scratch () in
  make_db (home ^ "/.local/share/opencode/opencode.db") (v1_sql ^ "\n" ^ v2_sql);
  Unix.putenv "HOME" home;
  Unix.putenv "MESH_CONF_DIR" (home ^ "/conf");
  Unix.putenv "MESH_CACHE_DIR" (home ^ "/cache");
  let module I = Mesh_history_index in
  let idx =
    I.create
      ~opencode:(I.opencode_of_store (S.opencode_store ~getenv:(env home)))
      ~codex_titles:S.codex_titles (I.env_of_process ())
  in
  ignore (I.refresh idx);
  let items, _, _ = I.listing idx ~since:None in
  let ids =
    List.filter_map
      (function `Assoc l -> ( match List.assoc_opt "id" l with Some (`String s) -> Some s | _ -> None) | _ -> None)
      items
  in
  Alcotest.(check (list string)) "both conversations" [ "ses_root0000001"; "ses_v2aaaaaaaa1" ]
    (List.sort compare ids);
  Alcotest.(check (list string)) "indexed search" [ "opencode:ses_root0000001" ]
    (I.search_opencode idx "needle" ~cancelled:(fun () -> false))

let () =
  Alcotest.run "history_sqlite"
    [
      ( "store",
        [
          Alcotest.test_case "path" `Quick path;
          Alcotest.test_case "python text" `Quick text;
          Alcotest.test_case "1.x schema" `Quick v1;
          Alcotest.test_case "2.x schema" `Quick v2;
          Alcotest.test_case "absent or corrupt" `Quick absent;
          Alcotest.test_case "codex titles" `Quick titles;
          Alcotest.test_case "index" `Quick index;
        ] );
    ]
