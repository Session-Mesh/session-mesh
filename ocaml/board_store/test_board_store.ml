(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The vectors of the former tests/test_board.py and tests/test_board_api.py's
   store part, the state machine over a test double, and processes racing for
   the compare-and-swap on the real file store. *)

open Board_ids
module J = Yojson.Safe

let cli = Sys.argv.(1)
let () = Unix.putenv "MESH_PORT" "1" (* never the default port; the store does not use one *)
let () = ignore (Unix.umask 0o077) (* as the program does *)

(* ---- fixtures ---- *)

let tmp_dir () =
  let d = Filename.temp_file "board-store-" "" in
  Sys.remove d;
  Unix.mkdir d 0o700;
  d

let rec rm_rf p =
  if (try Sys.is_directory p with Sys_error _ -> false) && (Unix.lstat p).st_kind = Unix.S_DIR then begin
    Array.iter (fun n -> rm_rf (Filename.concat p n)) (Sys.readdir p);
    Unix.rmdir p
  end
  else try Sys.remove p with Sys_error _ -> ()

let with_conf f =
  let root = tmp_dir () in
  Fun.protect ~finally:(fun () -> rm_rf root) (fun () -> f (Filename.concat root "conf"))

let board_file conf = Filename.concat conf "board.json"
let store_path conf = Option.get (Store_path.of_string (board_file conf))
let live ?(name = "alpha") ?(created = 1.0) () = `List [ `Assoc [ ("name", `String name); ("created", `Float created) ] ]

let doc ?(version = 0) ?(app_state = `Assoc []) elements =
  `Assoc [ ("elements", `List elements); ("appState", app_state); ("files", `Assoc []); ("version", `Int version) ]

let el ?(version = 0) ?(extra = []) id = `Assoc ([ ("id", `String id); ("version", `Int version) ] @ extra)
let req op fields = J.to_string (`Assoc (("version", `Int 1) :: ("op", `String op) :: fields))

let call conf frame =
  match Board_protocol.handle_file ~path:(store_path conf) frame with
  | Ok text -> J.from_string text
  | Error Board_protocol.Malformed_frame -> Alcotest.fail "malformed frame"

let result = function
  | `Assoc l when List.assoc_opt "result" l <> None -> List.assoc "result" l
  | other -> Alcotest.failf "expected a result, got %s" (J.to_string other)

let error_kind = function
  | `Assoc l -> (
      match List.assoc_opt "error" l with
      | Some (`Assoc e) -> (
          match List.assoc "kind" e, List.assoc "message" e with
          | `String k, `String m -> (k, m)
          | _ -> Alcotest.fail "error shape")
      | _ -> Alcotest.failf "expected an error, got %s" (J.to_string (`Assoc l)))
  | _ -> Alcotest.fail "reply shape"

let get conf ?(name = "alpha") ?created () =
  call conf (req "get" [ ("name", `String name); ("sessions", live ~name ?created ()) ])

let replace conf ?(name = "alpha") ?created ?(provenance = "owner") ?(at = `Float 1.0) document =
  call conf
    (req "replace"
       [ ("name", `String name); ("document", document); ("provenance", `String provenance); ("at", at);
         ("sessions", live ~name ?created ()) ])

let version_of = function `Assoc l -> List.assoc "version" l | _ -> Alcotest.fail "document"
let json_eq msg expected actual = Alcotest.(check string) msg (J.to_string expected) (J.to_string actual)

(* Documents are compared as values, whatever the key order. *)
let rec norm = function
  | `Assoc l -> `Assoc (List.sort compare (List.map (fun (k, v) -> (k, norm v)) l))
  | `List l -> `List (List.map norm l)
  | `Float f when Float.is_integer f && Float.abs f < 1e15 -> `Int (int_of_float f)
  | v -> v

let check_json msg expected actual = json_eq msg (norm expected) (norm actual)
let read_file p = In_channel.with_open_bin p In_channel.input_all
let write_file p s =
  Unix.mkdir (Filename.dirname p) 0o700 |> ignore;
  Out_channel.with_open_bin p (fun oc -> output_string oc s)

let write_file p s = try write_file p s with Unix.Unix_error (Unix.EEXIST, _, _) -> Out_channel.with_open_bin p (fun oc -> output_string oc s)
let corrupt_copies conf =
  Array.to_list (Sys.readdir conf) |> List.filter (fun n -> String.length n > 17 && String.sub n 0 17 = "board.json.corrup")

let stored conf = J.from_string (read_file (board_file conf))
let member k = function `Assoc l -> List.assoc k l | _ -> Alcotest.fail "member"

(* ---- the types ---- *)

let types () =
  Alcotest.(check bool) "relative path refused" true (Store_path.of_string "board.json" = None);
  (* the kernel resolves [..], as it did for the former Python store and does for the registry *)
  Alcotest.(check bool) "dotdot accepted" true (Store_path.of_string "/a/../b" <> None);
  Alcotest.(check bool) "nul refused" true (Store_path.of_string "/a\000b" = None);
  Alcotest.(check bool) "absolute accepted" true (Store_path.of_string "/a/b" <> None);
  Alcotest.(check bool) "invalid utf-8 name refused" true (Name.of_string "\xff" = None);
  Alcotest.(check bool) "negative revision refused" true (Revision.of_int (-1) = None);
  Alcotest.(check bool) "nan created refused" true (Created.of_float Float.nan = None);
  Alcotest.(check bool) "infinite instant refused" true (Instant.of_float Float.infinity = None);
  let three = Option.get (Revision.of_int 3) in
  Alcotest.(check bool) "stale refused" true
    (Revision.advance (Revision.Expected.of_revision Revision.zero) ~current:three = Error `Stale);
  match Revision.advance (Revision.Expected.of_revision three) ~current:three with
  | Ok r -> Alcotest.(check int) "advanced" 4 (Revision.to_int (Revision.of_next r))
  | Error `Stale -> Alcotest.fail "fresh writer refused"

(* ---- the vectors of test_board.py ---- *)

let missing_is_empty () =
  with_conf (fun conf ->
      check_json "empty" (doc []) (result (get conf ()));
      Alcotest.(check (pair string string)) "not live" ("not_live", "")
        (error_kind (call conf (req "get" [ ("name", `String "alpha"); ("sessions", `List []) ])));
      Alcotest.(check bool) "a read creates no file" false (Sys.file_exists (board_file conf)))

let write_is_cas_and_private () =
  with_conf (fun conf ->
      let saved = result (replace conf (doc [ `Assoc [ ("type", `String "rectangle"); ("id", `String "r") ] ])) in
      json_eq "version" (`Int 1) (version_of saved);
      check_json "read back" saved (result (get conf ()));
      Alcotest.(check int) "file mode" 0o600 (Unix.stat (board_file conf)).st_perm;
      Alcotest.(check int) "lock mode" 0o600 (Unix.stat (board_file conf ^ ".lock")).st_perm;
      Alcotest.(check int) "directory mode" 0o700 (Unix.stat conf).st_perm;
      check_json "created" (`Float 1.0) (member "created" (member "alpha" (member "boards" (stored conf))));
      Alcotest.(check (pair string string)) "stale" ("conflict", "") (error_kind (replace conf (doc []))))

let new_identity_is_empty () =
  with_conf (fun conf ->
      ignore (replace conf (doc []));
      check_json "empty" (doc []) (result (get conf ~created:2.0 ())))

let bad_documents =
  [ ("empty object", `Assoc []);
    ("bool version", `Assoc [ ("elements", `List []); ("appState", `Assoc []); ("files", `Assoc []); ("version", `Bool true) ]);
    ("files", `Assoc [ ("elements", `List []); ("appState", `Assoc []); ("files", `Assoc [ ("asset", `Assoc []) ]); ("version", `Int 0) ]);
    ("image", doc [ `Assoc [ ("type", `String "image") ] ]);
    ("element not an object", doc [ `String "not-object" ]);
    ("extra root key", `Assoc [ ("elements", `List []); ("appState", `Assoc []); ("files", `Assoc []); ("version", `Int 0); ("x", `Null) ]);
    ("negative version", doc ~version:(-1) []);
    ("float version", `Assoc [ ("elements", `List []); ("appState", `Assoc []); ("files", `Assoc []); ("version", `Float 1.0) ]);
    ("too many elements", doc (List.init 1001 (fun _ -> `Assoc [])));
    ("nan", doc ~app_state:(`Assoc [ ("n", `Float Float.nan) ]) []) ]

let rejects_invalid_documents () =
  List.iter
    (fun (label, d) ->
      match Board_document.of_json d with
      | Error Board_document.Malformed -> ()
      | Error Board_document.Too_large | Ok _ -> Alcotest.failf "%s accepted" label)
    bad_documents;
  let nested n = List.fold_left (fun acc _ -> `Assoc [ ("x", acc) ]) (`Assoc []) (List.init n Fun.id) in
  (* depth 64 below the root is the limit: appState is at depth 1 *)
  Alcotest.(check bool) "depth limit holds" true (Result.is_ok (Board_document.of_json (doc ~app_state:(nested 62) [])));
  Alcotest.(check bool) "depth over limit refused" true
    (Result.is_error (Board_document.of_json (doc ~app_state:(nested 65) [])));
  (* node budget: 10000 nodes *)
  Alcotest.(check bool) "node budget refused" true
    (Result.is_error (Board_document.of_json (doc ~app_state:(`List (List.init 10000 (fun _ -> `Null))) [])));
  let big = `String (String.make (1024 * 1024) 'x') in
  Alcotest.(check bool) "over 1 MiB" true
    (Board_document.of_json (doc ~app_state:(`Assoc [ ("k", big) ]) []) = Error Board_document.Too_large)

let invalid_replace_reports_before_liveness () =
  with_conf (fun conf ->
      let bad d provenance at expected =
        let reply =
          call conf
            (req "replace"
               [ ("name", `String "ghost"); ("document", d); ("provenance", provenance); ("at", at); ("sessions", `List []) ])
        in
        Alcotest.(check (pair string string)) "argument error wins over not-live" ("value", expected) (error_kind reply)
      in
      bad (`Assoc []) (`String "owner") (`Float 1.0) "Invalid Excalidraw document";
      bad (doc []) (`String "root") (`Float 1.0) "Invalid whiteboard provenance";
      bad (doc []) (`String "legacy-unknown") (`Float 1.0) "Invalid whiteboard provenance";
      bad (doc []) (`String "owner") (`String "now") "Invalid whiteboard date";
      bad (doc []) (`String "owner") `Null "Invalid whiteboard date";
      Alcotest.(check (pair string string)) "well-formed but not live" ("not_live", "")
        (error_kind
           (call conf
              (req "replace"
                 [ ("name", `String "ghost"); ("document", doc []); ("provenance", `String "owner");
                   ("at", `Float 1.0); ("sessions", `List []) ]))))

let corrupt_is_retained () =
  with_conf (fun conf ->
      write_file (board_file conf) "not json";
      check_json "fresh" (doc []) (result (get conf ()));
      Alcotest.(check int) "one forensic copy" 1 (List.length (corrupt_copies conf));
      Alcotest.(check string) "copy holds the bytes" "not json"
        (read_file (Filename.concat conf (List.hd (corrupt_copies conf))));
      Alcotest.(check bool) "no replacement written by a read" false (Sys.file_exists (board_file conf));
      (* two corruptions never overwrite each other *)
      write_file (board_file conf) "also bad";
      ignore (get conf ());
      Alcotest.(check int) "two copies" 2 (List.length (corrupt_copies conf)))

let corrupt_variants () =
  let doc_ok = J.to_string (doc []) in
  let cases =
    [ ("unknown version", {|{"version":4,"boards":{}}|});
      ("extra root key", {|{"version":3,"boards":{},"x":1}|});
      ("boards not an object", {|{"version":3,"boards":[]}|});
      ("missing history", Printf.sprintf {|{"version":3,"boards":{"a":{"created":1.0,"document":%s,"provenance":"owner"}}}|} doc_ok);
      ("v1 with history", Printf.sprintf {|{"version":1,"boards":{"a":{"created":1.0,"document":%s,"history":[]}}}|} doc_ok);
      ("bad provenance", Printf.sprintf {|{"version":3,"boards":{"a":{"created":1.0,"document":%s,"history":[],"provenance":"root"}}}|} doc_ok);
      ("non-finite created", Printf.sprintf {|{"version":3,"boards":{"a":{"created":NaN,"document":%s,"history":[],"provenance":"owner"}}}|} doc_ok);
      ("bad document", {|{"version":3,"boards":{"a":{"created":1.0,"document":{},"history":[],"provenance":"owner"}}}|});
      ("history too long",
       Printf.sprintf {|{"version":3,"boards":{"a":{"created":1.0,"document":%s,"history":[%s],"provenance":"owner"}}}|} doc_ok
         (String.concat "," (List.init 21 (fun _ -> Printf.sprintf {|{"document":%s,"provenance":"owner","at":1.0}|} doc_ok))));
      ("snapshot with extra key", Printf.sprintf {|{"version":3,"boards":{"a":{"created":1.0,"document":%s,"history":[{"document":%s,"provenance":"owner","at":1.0,"x":1}],"provenance":"owner"}}}|} doc_ok doc_ok);
      ("empty file", "");
      ("invalid utf-8", "{\"version\":3,\"boards\":{\"\xff\":{}}}");
      ("array", "[]") ]
  in
  List.iter
    (fun (label, text) ->
      with_conf (fun conf ->
          write_file (board_file conf) text;
          check_json label (doc []) (result (get conf ()));
          Alcotest.(check int) (label ^ ": quarantined") 1 (List.length (corrupt_copies conf));
          Alcotest.(check bool) (label ^ ": original moved") false (Sys.file_exists (board_file conf))))
    cases

(* Text that Python's json.loads refused (so the former store quarantined it) or
   accepted only to refuse the value (NaN, Infinity, 1e400 are not finite) is
   quarantined; the shared OCaml decoder accepts some of it (unquoted keys).
   Python's own verdicts, recorded: json.loads rejects every case but the
   three non-finite ones. *)
let stored_file_is_strict_json () =
  let doc_ok = J.to_string (doc []) in
  let with_app app = Printf.sprintf {|{"elements":[],"appState":%s,"files":{},"version":0}|} app in
  let store ?(created = "1.0") document =
    Printf.sprintf {|{"version":3,"boards":{"alpha":{"created":%s,"document":%s,"history":[],"provenance":"owner"}}}|}
      created document
  in
  let cases =
    [ ("unquoted root key", Printf.sprintf {|{version:3,"boards":{}}|});
      ("unquoted key in appState", store (with_app "{zoom:1}"));
      ("NaN created", store ~created:"NaN" doc_ok);
      ("Infinity created", store ~created:"Infinity" doc_ok);
      ("overflowing created", store ~created:"1e400" doc_ok);
      ("single quotes", store (with_app "{\"a\":'b'}"));
      ("leading zero", store ~created:"01" doc_ok);
      ("plus sign", store ~created:"+1" doc_ok);
      ("bare fraction", store ~created:".5" doc_ok);
      ("hexadecimal", store ~created:"0x1" doc_ok);
      ("trailing comma", store (with_app {|{"a":1,}|}));
      ("bad escape", store (with_app {|{"a":"\x"}|}));
      ("trailing text", store doc_ok ^ " x");
      ("capitalised literal", store (with_app {|{"a":True}|})) ]
  in
  List.iter
    (fun (label, text) ->
      with_conf (fun conf ->
          write_file (board_file conf) text;
          check_json label (doc []) (result (get conf ()));
          Alcotest.(check int) (label ^ ": quarantined") 1 (List.length (corrupt_copies conf))))
    cases;
  (* json.loads keeps the last of duplicated keys; so does the store *)
  with_conf (fun conf ->
      write_file (board_file conf)
        (store (Printf.sprintf {|{"elements":[],"appState":{"a":1,"a":2},"files":{},"version":4}|}));
      json_eq "last duplicate wins" (`Int 4) (version_of (result (get conf ())));
      Alcotest.(check int) "not quarantined" 0 (List.length (corrupt_copies conf)))

(* A store far above every frame limit is still a store. *)
let large_store_is_decoded () =
  let text = J.to_string (`Assoc [ ("version", `Int 3); ("boards", `Assoc []) ]) ^ String.make (40 * 1024 * 1024) ' ' in
  Alcotest.(check bool) "decoded" true (Board_file_backend.decode text <> None)

let save_failure_on_the_file_store () =
  if Unix.getuid () = 0 then ()
  else
    with_conf (fun conf ->
        let saved = result (replace conf (doc [ el "a" ])) in
        let before = read_file (board_file conf) in
        (* the store and its lock exist; the directory refuses the replacement *)
        Unix.chmod conf 0o500;
        Fun.protect ~finally:(fun () -> Unix.chmod conf 0o700) (fun () ->
            Alcotest.(check (pair string string)) "typed storage error"
              ("storage", "Could not save the whiteboard") (error_kind (replace conf (doc ~version:1 [ el "b" ]))));
        Alcotest.(check string) "the store is untouched" before (read_file (board_file conf));
        check_json "still the saved document" saved (result (get conf ())))

let unreadable_store_is_retained () =
  with_conf (fun conf ->
      (* a directory where the file should be: unreadable, moved aside *)
      Unix.mkdir conf 0o700;
      Unix.mkdir (board_file conf) 0o700;
      check_json "fresh" (doc []) (result (get conf ()));
      Alcotest.(check int) "moved aside" 1 (List.length (corrupt_copies conf)))

let quarantine_failure_fails_closed () =
  if Unix.getuid () = 0 then ()
  else
    with_conf (fun conf ->
        write_file (board_file conf) "not json";
        (* the lock is taken, but the directory refuses the rename *)
        let lock = Unix.openfile (board_file conf ^ ".lock") [ Unix.O_CREAT; Unix.O_WRONLY ] 0o600 in
        Unix.close lock;
        Unix.chmod conf 0o500;
        Fun.protect ~finally:(fun () -> Unix.chmod conf 0o700) (fun () ->
            Alcotest.(check (pair string string)) "storage error"
              ("storage", "Whiteboard document corrupted, cannot save") (error_kind (get conf ())));
        Alcotest.(check string) "the bytes are untouched" "not json" (read_file (board_file conf)))

let lock_failure_fails_closed () =
  with_conf (fun conf ->
      (* the configuration directory is a regular file: the lock cannot be created *)
      write_file conf "";
      Unix.chmod conf 0o600;
      Alcotest.(check (pair string string)) "unavailable" ("storage", "Whiteboard storage unavailable")
        (error_kind (get conf ())))

let transfer_and_remove () =
  with_conf (fun conf ->
      let saved = result (replace conf ~name:"old" ~created:3.0 (doc [ `Assoc [ ("type", `String "text") ] ])) in
      let transfer oc nc =
        result
          (call conf
             (req "transfer"
                [ ("old_name", `String "old"); ("old_created", `Float oc); ("new_name", `String "new"); ("new_created", `Float nc) ]))
      in
      json_eq "wrong incarnation" (`Bool false) (transfer 9.0 4.0);
      json_eq "transferred" (`Bool true) (transfer 3.0 4.0);
      check_json "moved" saved (result (get conf ~name:"new" ~created:4.0 ()));
      let remove c = result (call conf (req "remove" [ ("name", `String "new"); ("created", `Float c) ])) in
      json_eq "wrong created" (`Bool false) (remove 99.0);
      json_eq "removed" (`Bool true) (remove 4.0);
      check_json "gone" (doc []) (result (get conf ~name:"new" ~created:4.0 ())))

let v1_migrates () =
  with_conf (fun conf ->
      let original = doc ~version:4 [ el ~version:1 "kept" ~extra:[ ("type", `String "rectangle") ] ] in
      write_file (board_file conf)
        (J.to_string (`Assoc [ ("version", `Int 1); ("boards", `Assoc [ ("alpha", `Assoc [ ("created", `Float 1.0); ("document", original) ]) ]) ]));
      check_json "document kept" original (result (get conf ()));
      let migrated = stored conf in
      json_eq "version 3" (`Int 3) (member "version" migrated);
      check_json "entry" (`Assoc [ ("created", `Float 1.0); ("document", original); ("history", `List []); ("provenance", `String "legacy-unknown") ])
        (member "alpha" (member "boards" migrated));
      Alcotest.(check int) "no quarantine" 0 (List.length (corrupt_copies conf)))

let v1_migrates_even_if_the_operation_conflicts () =
  with_conf (fun conf ->
      write_file (board_file conf)
        (J.to_string (`Assoc [ ("version", `Int 1); ("boards", `Assoc [ ("alpha", `Assoc [ ("created", `Float 1.0); ("document", doc ~version:4 []) ]) ]) ]));
      Alcotest.(check (pair string string)) "conflict" ("conflict", "") (error_kind (replace conf (doc ~version:0 [])));
      json_eq "upgraded anyway" (`Int 3) (member "version" (stored conf)))

let v2_migrates_provenance () =
  with_conf (fun conf ->
      let old = doc ~version:1 [ el "old" ] in
      write_file (board_file conf)
        (J.to_string
           (`Assoc
             [ ("version", `Int 2);
               ("boards",
                `Assoc
                  [ ("alpha",
                     `Assoc
                       [ ("created", `Float 1.0); ("document", doc ~version:2 [ el ~version:1 "new" ]);
                         ("history", `List [ `Assoc [ ("document", old); ("provenance", `String "mcp-session"); ("at", `Float 1.0) ] ]) ]) ]) ]));
      let items = result (call conf (req "revisions" [ ("name", `String "alpha"); ("sessions", live ()) ])) in
      let summary v = `Assoc [ ("version", `Int v); ("element_count", `Int 1); ("status", `String "available"); ("provenance", `String "legacy-unknown") ] in
      check_json "legacy provenance" (`List [ summary 1; summary 2 ]) items;
      json_eq "version 3" (`Int 3) (member "version" (stored conf)))

let history_is_bounded () =
  with_conf (fun conf ->
      for v = 0 to 20 do
        ignore
          (replace conf ~provenance:(if v mod 2 = 1 then "mcp-session" else "owner") ~at:(`Float (float_of_int v))
             (doc ~version:v [ el ~version:v "one" ]))
      done;
      let entry () = member "alpha" (member "boards" (stored conf)) in
      let history () = match member "history" (entry ()) with `List l -> l | _ -> Alcotest.fail "history" in
      Alcotest.(check int) "bounded" 20 (List.length (history ()));
      json_eq "oldest kept is 1" (`Int 1) (version_of (member "document" (List.hd (history ()))));
      let provenances = List.sort_uniq compare (List.map (fun s -> J.to_string (member "provenance" s)) (history ())) in
      Alcotest.(check (list string)) "both writers" [ {|"mcp-session"|}; {|"owner"|} ] provenances;
      ignore
        (call conf
           (req "transfer" [ ("old_name", `String "alpha"); ("old_created", `Float 1.0); ("new_name", `String "beta"); ("new_created", `Float 2.0) ]));
      let beta = member "beta" (member "boards" (stored conf)) in
      Alcotest.(check int) "history moves" 20 (match member "history" beta with `List l -> List.length l | _ -> -1);
      ignore (call conf (req "remove" [ ("name", `String "beta"); ("created", `Float 2.0) ]));
      check_json "purged" (`Assoc []) (member "boards" (stored conf)))

let leaky = [ "old"; "new"; "private"; "changed"; "44" ]

let no_leak label text =
  List.iter
    (fun w ->
      let n = String.length w in
      let rec scan i = i + n <= String.length text && (String.sub text i n = w || scan (i + 1)) in
      if scan 0 then Alcotest.failf "%s leaks %S" label w)
    leaky

let two_revisions conf =
  ignore (replace conf (doc [ el "old" ~extra:[ ("text", `String "private") ] ]));
  ignore
    (replace conf ~provenance:"mcp-session"
       (doc ~version:1 [ el ~version:1 "old" ~extra:[ ("text", `String "changed") ]; el "new" ~extra:[ ("x", `Int 44) ] ]))

let revisions_and_diff () =
  with_conf (fun conf ->
      two_revisions conf;
      let summary v n p = `Assoc [ ("version", `Int v); ("element_count", `Int n); ("status", `String "available"); ("provenance", `String p) ] in
      let revisions = result (call conf (req "revisions" [ ("name", `String "alpha"); ("sessions", live ()) ])) in
      check_json "revisions" (`List [ summary 0 0 "legacy-unknown"; summary 1 1 "owner"; summary 2 2 "mcp-session" ]) revisions;
      let diff b a = result (call conf (req "revision_diff" [ ("name", `String "alpha"); ("before", b); ("after", a); ("sessions", live ()) ])) in
      let d = diff (`Int 1) (`Int 2) in
      check_json "diff" (`Assoc [ ("status", `String "available"); ("added", `Int 1); ("removed", `Int 0); ("modified", `Int 1) ]) d;
      no_leak "diff" (J.to_string d);
      no_leak "revisions" (J.to_string revisions);
      let unavailable = `Assoc [ ("status", `String "unavailable") ] in
      List.iter
        (fun (b, a) -> check_json "unavailable" unavailable (diff b a))
        [ (`Int 7, `Int 2); (`Int 1, `Int 1); (`Bool true, `Int 2); (`Int (-1), `Int 2); (`String "1", `Int 2) ];
      let one v = result (call conf (req "revision" [ ("name", `String "alpha"); ("revision", v); ("sessions", live ()) ])) in
      check_json "one revision" (summary 1 1 "owner") (one (`Int 1));
      check_json "unknown revision" unavailable (one (`Int 9));
      check_json "bad version" unavailable (one (`Bool false));
      (* a malformed version is answered without a liveness check, as before *)
      check_json "bad version, not live" unavailable
        (result (call conf (req "revision" [ ("name", `String "ghost"); ("revision", `String "x"); ("sessions", `List []) ]))))

let latest_change () =
  with_conf (fun conf ->
      let latest () = result (call conf (req "latest_change" [ ("name", `String "alpha"); ("sessions", live ()) ])) in
      check_json "none yet" (`Assoc [ ("status", `String "unavailable") ]) (latest ());
      two_revisions conf;
      let change = latest () in
      check_json "change"
        (`Assoc
          [ ("status", `String "available");
            ("from", `Assoc [ ("version", `Int 1); ("element_count", `Int 1); ("provenance", `String "owner") ]);
            ("to", `Assoc [ ("version", `Int 2); ("element_count", `Int 2); ("provenance", `String "mcp-session") ]);
            ("diff", `Assoc [ ("added", `Int 1); ("removed", `Int 0); ("modified", `Int 1) ]) ])
        change;
      no_leak "latest change" (J.to_string change))

let restore () =
  with_conf (fun conf ->
      ignore (replace conf (doc [ el "old" ]));
      ignore (replace conf (doc ~version:1 [ el "new" ]));
      let go ?(version = `Int 1) ?(expected = `Int 2) ?(provenance = "mcp-session") ?(at = `Float 5.0) () =
        call conf
          (req "restore"
             [ ("name", `String "alpha"); ("revision", version); ("expected_revision", expected);
               ("provenance", `String provenance); ("at", at); ("sessions", live ()) ])
      in
      let restored = result (go ()) in
      check_json "restored as a new revision" (doc ~version:3 [ el "old" ]) restored;
      Alcotest.(check (pair string string)) "stale expected" ("conflict", "") (error_kind (go ()));
      Alcotest.(check (pair string string)) "unknown revision" ("value", "Whiteboard revision unavailable")
        (error_kind (go ~version:(`Int 99) ~expected:(`Int 3) ()));
      Alcotest.(check (pair string string)) "nan at" ("value", "Invalid whiteboard date")
        (error_kind (call conf (req "restore" [ ("name", `String "alpha"); ("revision", `Int 1); ("expected_revision", `Int 3); ("provenance", `String "owner"); ("at", `String "nan"); ("sessions", live ()) ])));
      Alcotest.(check (pair string string)) "bad arguments" ("value", "Invalid whiteboard restore")
        (error_kind (go ~version:(`Int (-1)) ()));
      Alcotest.(check (pair string string)) "bad provenance" ("value", "Invalid whiteboard restore")
        (error_kind (go ~provenance:"legacy-unknown" ()));
      let history = member "history" (member "alpha" (member "boards" (stored conf))) in
      json_eq "snapshot of the replaced current" (`String "owner")
        (match history with `List l -> member "provenance" (List.nth l (List.length l - 1)) | _ -> `Null))

let ambiguous_diffs () =
  let d els version = Result.get_ok (Board_document.of_json (doc ~version els)) in
  List.iter
    (fun (label, a, b) -> Alcotest.(check bool) label true (Board_document.diff a b = Board_document.Diff.Unavailable))
    [ ("duplicate id", d [ el "dup"; el ~version:1 "dup" ] 0, d [] 1);
      ("empty id", d [ el "" ] 0, d [] 1);
      ("bad element version", d [ `Assoc [ ("id", `String "bad"); ("version", `Bool true) ] ] 0, d [] 1);
      ("same version, other content", d [ el "same" ~extra:[ ("text", `String "one") ] ] 0, d [ el "same" ~extra:[ ("text", `String "two") ] ] 0) ]

(* ---- the state machine over a test double ---- *)

module Mem = struct
  type t = {
    mutable state : Board_state.t;
    mutable legacy : bool;
    mutable fail_save : bool;
    mutable held : bool;
    mutable saves : int;
  }

  let create () = { state = Board_state.empty; legacy = false; fail_save = false; held = false; saves = 0 }

  let transact t f =
    if t.held then Alcotest.fail "the lock is not reentrant";
    t.held <- true;
    Fun.protect ~finally:(fun () -> t.held <- false) (fun () ->
        let outcome, write = f (if t.legacy then Board_store.Needs_upgrade t.state else Board_store.Current t.state) in
        match Board_store.Write.state write with
        | None -> Ok outcome
        | Some _ when t.fail_save -> Error Board_store.Save_failed
        | Some state ->
            t.state <- state;
            t.saves <- t.saves + 1;
            t.legacy <- false;
            Ok outcome)
end

module S = Board_store.Make (Mem)

let ident name created = { Board_state.Identity.name = Option.get (Name.of_string name); created = Option.get (Created.of_float created) }
let sessions l = Board_state.Live.of_sessions (List.map (fun (n, c) -> ident n c) l)
let member_of l n = Option.get (Board_state.Live.resolve l (Option.get (Name.of_string n)))
let document ?(version = 0) els = Result.get_ok (Board_document.of_json (doc ~version els))
let at = Option.get (Instant.of_float 1.0)
let rev = Fun.compose Option.get Revision.of_int

let store_error_testable =
  Alcotest.testable
    (fun fmt e ->
      Format.pp_print_string fmt
        (match e with
         | Board_store.Conflict -> "conflict"
         | Board_store.Revision_unavailable -> "revision-unavailable"
         | Board_store.Storage Board_store.Unavailable -> "unavailable"
         | Board_store.Storage Board_store.Corrupt_not_preserved -> "corrupt"
         | Board_store.Storage Board_store.Save_failed -> "save-failed"))
    ( = )

let double_state_machine () =
  let m = Mem.create () in
  let live = member_of (sessions [ ("a", 1.0) ]) "a" in
  (* reads write nothing *)
  ignore (S.get m live);
  ignore (S.revisions m live);
  Alcotest.(check int) "reads do not save" 0 m.saves;
  (* a legacy store is written back by the first operation, even a refused one *)
  m.legacy <- true;
  (match S.replace m live ~document:(document ~version:3 []) ~writer:Writer.Owner ~at with
   | Error e -> Alcotest.check store_error_testable "stale write refused" Board_store.Conflict e
   | Ok _ -> Alcotest.fail "a stale write was accepted");
  Alcotest.(check int) "upgrade persisted after a conflict" 1 m.saves;
  m.legacy <- true;
  ignore (S.get m live);
  Alcotest.(check int) "upgrade persisted by a read" 2 m.saves;
  ignore (S.get m live);
  Alcotest.(check int) "no repeat" 2 m.saves;
  (* a failing save leaves the state unchanged and says so *)
  m.fail_save <- true;
  (match S.replace m live ~document:(document []) ~writer:Writer.Owner ~at with
   | Error (Board_store.Storage Board_store.Save_failed) -> ()
   | Ok _ | Error _ -> Alcotest.fail "expected a save failure");
  m.fail_save <- false;
  Alcotest.(check int) "still the empty document" 0
    (Revision.to_int (Board_document.revision (Result.get_ok (S.get m live))));
  (* another incarnation of the name sees an empty board and cannot write to the old one *)
  ignore (S.replace m live ~document:(document []) ~writer:Writer.Owner ~at);
  let reborn = member_of (sessions [ ("a", 2.0) ]) "a" in
  Alcotest.(check int) "reborn board is empty" 0
    (Revision.to_int (Board_document.revision (Result.get_ok (S.get m reborn))))

(* Against a model: successful writes count up from zero, a stale writer never
   commits, history keeps at most 20 snapshots and restore adds a revision. *)
let model () =
  Random.init 20260101;
  let m = Mem.create () in
  let live = member_of (sessions [ ("a", 1.0) ]) "a" in
  let model_version = ref 0 in
  for _ = 1 to 400 do
    let current = Revision.to_int (Board_document.revision (Result.get_ok (S.get m live))) in
    Alcotest.(check int) "model" !model_version current;
    match Random.int 3 with
    | 0 ->
        let base = max 0 (current - Random.int 3) in
        let result = S.replace m live ~document:(document ~version:base []) ~writer:Writer.Mcp_session ~at in
        if base = current then (
          incr model_version;
          Alcotest.(check bool) "fresh writer commits" true (Result.is_ok result))
        else Alcotest.(check bool) "stale writer refused" true (result = Error Board_store.Conflict)
    | 1 ->
        let target = Random.int (current + 2) in
        let retained = List.map (fun s -> Revision.to_int s.Board_store.revision) (Result.get_ok (S.revisions m live)) in
        let result = S.restore m live ~revision:(rev target) ~expected:(Revision.Expected.of_revision (rev current)) ~writer:Writer.Owner ~at in
        let was_retained = List.mem target retained in
        if was_retained then (
          incr model_version;
          Alcotest.(check bool) "restore of a retained revision" true (Result.is_ok result))
        else Alcotest.(check bool) "restore of a lost revision" true (result = Error Board_store.Revision_unavailable)
    | _ ->
        let items = Result.get_ok (S.revisions m live) in
        Alcotest.(check bool) "at most 21 revisions" true (List.length items <= 21)
  done

(* ---- processes racing on the real store ---- *)

let run_cli conf frames =
  let env = [| "PATH=/usr/bin:/bin"; "MESH_CONF_DIR=" ^ conf; "MESH_PORT=1" |] in
  let spawn frame =
    let in_r, in_w = Unix.pipe ~cloexec:true () and out_r, out_w = Unix.pipe ~cloexec:true () in
    let pid = Unix.create_process_env cli [| cli; "--board-store" |] env in_r out_w Unix.stderr in
    Unix.close in_r;
    Unix.close out_w;
    let oc = Unix.out_channel_of_descr in_w in
    output_string oc (frame ^ "\n");
    close_out oc;
    (pid, out_r)
  in
  let started = List.map spawn frames in
  List.map
    (fun (pid, out_r) ->
      let ic = Unix.in_channel_of_descr out_r in
      let text = In_channel.input_all ic in
      close_in ic;
      match Unix.waitpid [] pid with
      | _, Unix.WEXITED 0 -> J.from_string text
      | _, _ -> Alcotest.failf "the program failed on %s" text)
    started

let cas_race_between_processes () =
  with_conf (fun conf ->
      let frames =
        List.init 8 (fun i ->
            req "replace"
              [ ("name", `String "alpha"); ("document", doc [ el (Printf.sprintf "writer-%d" i) ]);
                ("provenance", `String "owner"); ("at", `Float 1.0); ("sessions", live ()) ])
      in
      let replies = run_cli conf frames in
      let oks = List.filter (function `Assoc l -> List.mem_assoc "result" l | _ -> false) replies in
      let conflicts = List.filter (fun r -> match error_kind r with "conflict", _ -> true | _ -> false) (List.filter (fun r -> not (List.memq r oks)) replies) in
      Alcotest.(check int) "exactly one writer wins" 1 (List.length oks);
      Alcotest.(check int) "the others see a conflict" 7 (List.length conflicts);
      json_eq "one revision" (`Int 1) (version_of (result (get conf ()))))

let increments_between_forked_writers () =
  with_conf (fun conf ->
      let writers = 6 and each = 10 in
      let child i =
        for n = 1 to each do
          let rec attempt () =
            let current = result (get conf ()) in
            let base = match version_of current with `Int v -> v | _ -> 0 in
            let document = doc ~version:base [ el (Printf.sprintf "w%d-%d" i n) ] in
            match replace conf ~provenance:"mcp-session" document with
            | `Assoc l when List.mem_assoc "result" l -> ()
            | _ -> attempt ()
          in
          attempt ()
        done
      in
      let pids =
        List.init writers (fun i ->
            match Unix.fork () with
            | 0 -> (try child i; Unix._exit 0 with _ -> Unix._exit 1)
            | pid -> pid)
      in
      List.iter (fun pid -> match Unix.waitpid [] pid with _, Unix.WEXITED 0 -> () | _ -> Alcotest.fail "writer failed") pids;
      json_eq "no lost update" (`Int (writers * each)) (version_of (result (get conf ())));
      let entry = member "alpha" (member "boards" (stored conf)) in
      Alcotest.(check int) "history bounded" 20 (match member "history" entry with `List l -> List.length l | _ -> -1);
      Alcotest.(check int) "no quarantine" 0 (List.length (corrupt_copies conf)))

let program_protocol () =
  with_conf (fun conf ->
      let reply = List.hd (run_cli conf [ req "get" [ ("name", `String "alpha"); ("sessions", live ()) ] ]) in
      check_json "empty through the program" (doc []) (result reply);
      (* closed schema: an unknown field is a malformed frame (exit 64) *)
      let env = [| "PATH=/usr/bin:/bin"; "MESH_CONF_DIR=" ^ conf |] in
      let status frame =
        let in_r, in_w = Unix.pipe ~cloexec:true () in
        let pid = Unix.create_process_env cli [| cli; "--board-store" |] env in_r Unix.stdout Unix.stderr in
        Unix.close in_r;
        let oc = Unix.out_channel_of_descr in_w in
        output_string oc frame;
        close_out oc;
        match Unix.waitpid [] pid with _, Unix.WEXITED n -> n | _, _ -> -1
      in
      Alcotest.(check int) "unknown field" 64 (status (req "get" [ ("name", `String "a"); ("sessions", live ()); ("x", `Null) ] ^ "\n"));
      Alcotest.(check int) "unknown operation" 64 (status (req "drop" [] ^ "\n"));
      Alcotest.(check int) "no newline" 64 (status (req "get" [ ("name", `String "a"); ("sessions", live ()) ]));
      Alcotest.(check int) "not json" 64 (status "hello\n");
      (* Python never sends a duplicated key: a frame with one, at any depth, is malformed *)
      let dup frame = status (frame ^ "\n") in
      Alcotest.(check int) "duplicate top-level field" 64 (dup {|{"version":1,"op":"get","op":"get","name":"a","sessions":[]}|});
      Alcotest.(check int) "duplicate in a session" 64
        (dup {|{"version":1,"op":"get","name":"a","sessions":[{"name":"a","name":"a","created":1}]}|});
      let validate document = dup (Printf.sprintf {|{"version":1,"op":"validate","document":%s}|} document) in
      Alcotest.(check int) "duplicate in appState" 64
        (validate {|{"elements":[],"appState":{"x":1,"x":1},"files":{},"version":0}|});
      Alcotest.(check int) "duplicated type hiding an image" 64
        (validate {|{"elements":[{"type":"rectangle","type":"image"}],"appState":{},"files":{},"version":0}|});
      Alcotest.(check int) "distinct keys" 0 (validate {|{"elements":[{"x":1,"y":{"x":2}}],"appState":{},"files":{},"version":0}|});
      (* strict JSON: what Python's json.loads refuses, or never sends (NaN) *)
      Alcotest.(check int) "unquoted key" 64 (validate {|{"elements":[],"appState":{zoom:1},"files":{},"version":0}|});
      Alcotest.(check int) "NaN" 64 (validate {|{"elements":[],"appState":{"z":NaN},"files":{},"version":0}|});
      (* a lone surrogate cannot be encoded as UTF-8: Python refused it, never stored U+FFFD for it *)
      let text s = validate (Printf.sprintf {|{"elements":[{"text":"%s"}],"appState":{},"files":{},"version":0}|} s) in
      Alcotest.(check int) "lone high surrogate" 64 (text {|\ud800|});
      Alcotest.(check int) "lone low surrogate" 64 (text {|\udc00|});
      Alcotest.(check int) "reversed pair" 64 (text {|\udc00\ud800|});
      Alcotest.(check int) "high surrogate before a non-surrogate escape" 64 (text {|\ud800A|});
      Alcotest.(check int) "high surrogate at the end of the text" 64 (text {|a\uD800|});
      Alcotest.(check int) "lone surrogate in a key" 64
        (validate {|{"elements":[{"\ud800":1}],"appState":{},"files":{},"version":0}|});
      Alcotest.(check int) "lone surrogate in a name" 64
        (dup {|{"version":1,"op":"get","name":"\ud800","sessions":[{"name":"\ud800","created":1}]}|});
      Alcotest.(check int) "valid pair" 0 (text {|😀|});
      Alcotest.(check int) "escaped backslash then u" 0 (text {|\\ud800|});
      Alcotest.(check int) "replacement character itself" 0 (text {|�|});
      (* a configuration directory named with [..] is resolved by the kernel, as before *)
      let dotted = Filename.concat (Filename.concat conf "..") (Filename.basename conf) in
      let env = [| "PATH=/usr/bin:/bin"; "MESH_CONF_DIR=" ^ dotted |] in
      let in_r, in_w = Unix.pipe ~cloexec:true () and out_r, out_w = Unix.pipe ~cloexec:true () in
      let pid = Unix.create_process_env cli [| cli; "--board-store" |] env in_r out_w Unix.stderr in
      Unix.close in_r;
      Unix.close out_w;
      let oc = Unix.out_channel_of_descr in_w in
      output_string oc (req "get" [ ("name", `String "alpha"); ("sessions", live ()) ] ^ "\n");
      close_out oc;
      let text = In_channel.input_all (Unix.in_channel_of_descr out_r) in
      (match Unix.waitpid [] pid with
       | _, Unix.WEXITED 0 -> check_json "served through a dotted path" (doc []) (result (J.from_string text))
       | _, _ -> Alcotest.fail "a configuration directory with .. was refused"))

let () =
  Alcotest.run ~argv:[| Sys.argv.(0) |] "board_store"
    [ ("types", [ Alcotest.test_case "smart constructors" `Quick types ]);
      ( "vectors",
        [ Alcotest.test_case "missing document is empty and bound to live identity" `Quick missing_is_empty;
          Alcotest.test_case "write is CAS and a private file" `Quick write_is_cas_and_private;
          Alcotest.test_case "same name, new identity is empty" `Quick new_identity_is_empty;
          Alcotest.test_case "documents are validated" `Quick rejects_invalid_documents;
          Alcotest.test_case "arguments are refused before liveness" `Quick invalid_replace_reports_before_liveness;
          Alcotest.test_case "transfer and remove" `Quick transfer_and_remove;
          Alcotest.test_case "history is bounded and follows its identity" `Quick history_is_bounded;
          Alcotest.test_case "revisions and diffs never return element data" `Quick revisions_and_diff;
          Alcotest.test_case "latest change" `Quick latest_change;
          Alcotest.test_case "restore" `Quick restore;
          Alcotest.test_case "ambiguous diffs fail closed" `Quick ambiguous_diffs ] );
      ( "files",
        [ Alcotest.test_case "corrupt file is retained" `Quick corrupt_is_retained;
          Alcotest.test_case "corrupt variants are quarantined" `Quick corrupt_variants;
          Alcotest.test_case "stored file is strict JSON" `Quick stored_file_is_strict_json;
          Alcotest.test_case "a large store is decoded" `Quick large_store_is_decoded;
          Alcotest.test_case "save failure on the file store" `Quick save_failure_on_the_file_store;
          Alcotest.test_case "unreadable store is retained" `Quick unreadable_store_is_retained;
          Alcotest.test_case "quarantine failure fails closed" `Quick quarantine_failure_fails_closed;
          Alcotest.test_case "lock failure fails closed" `Quick lock_failure_fails_closed;
          Alcotest.test_case "v1 migrates" `Quick v1_migrates;
          Alcotest.test_case "migration persists even on conflict" `Quick v1_migrates_even_if_the_operation_conflicts;
          Alcotest.test_case "v2 provenance becomes unknown" `Quick v2_migrates_provenance ] );
      ( "state machine",
        [ Alcotest.test_case "test double" `Quick double_state_machine;
          Alcotest.test_case "against a model" `Quick model ] );
      ( "processes",
        [ Alcotest.test_case "CAS race between programs" `Slow cas_race_between_processes;
          Alcotest.test_case "no lost update between forked writers" `Slow increments_between_forked_writers;
          Alcotest.test_case "the program's protocol" `Quick program_protocol ] ) ]
