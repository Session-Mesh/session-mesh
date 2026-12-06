(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The real file effects of the lifecycle routes: what fsutil.atomic_write,
   organize._locked, Path.read_text and fsutil.conversation_optional do. The
   routes themselves are checked against server.py's recorded answers in
   tests/web-front-lifecycle.test.ts. *)

external flock_try : Unix.file_descr -> bool = "mesh_worklog_flock_try"

let scratch () =
  let dir = Filename.temp_file "front-lifecycle-" "" in
  Sys.remove dir;
  Unix.mkdir dir 0o700;
  dir

let write path text = Out_channel.with_open_bin path (fun oc -> output_string oc text)
let read path = In_channel.with_open_bin path In_channel.input_all
let read_kind = function `Missing -> "missing" | `Unreadable -> "unreadable" | `Text t -> "text:" ^ t

let read_text () =
  let dir = scratch () in
  let path = Filename.concat dir "f" in
  Alcotest.(check string) "missing" "missing" (read_kind (Lifecycle_files.read_text path));
  write path "{\"a\": 1}";
  Alcotest.(check string) "text" "text:{\"a\": 1}" (read_kind (Lifecycle_files.read_text path));
  write path "\xff\xfe";
  Alcotest.(check string) "not UTF-8" "unreadable" (read_kind (Lifecycle_files.read_text path));
  Alcotest.(check string) "a directory" "unreadable" (read_kind (Lifecycle_files.read_text dir))

let atomic_write () =
  let dir = scratch () in
  let path = Filename.concat (Filename.concat dir "sub") "mesh.json" in
  Alcotest.(check bool) "written" true (Result.is_ok (Lifecycle_files.atomic_write path "one"));
  Alcotest.(check string) "content" "one" (read path);
  Alcotest.(check int) "mode 0600" 0o600 (Unix.stat path).st_perm;
  Alcotest.(check bool) "replaced" true (Result.is_ok (Lifecycle_files.atomic_write ~sync_dir:true path "two"));
  Alcotest.(check string) "new content" "two" (read path);
  Alcotest.(check (list string)) "no temporary file left" [ "mesh.json" ]
    (Array.to_list (Sys.readdir (Filename.dirname path)));
  (* a directory in the way: the rename fails, the temporary file is removed *)
  let blocked = Filename.concat dir "blocked" in
  Unix.mkdir blocked 0o700;
  Unix.mkdir (Filename.concat blocked "x") 0o700;
  write (Filename.concat (Filename.concat blocked "x") "keep") "";
  Alcotest.(check bool) "refused" true (Result.is_error (Lifecycle_files.atomic_write (Filename.concat blocked "x") "t"));
  Alcotest.(check (list string)) "only the directory" [ "x" ] (Array.to_list (Sys.readdir blocked))

let with_flock () =
  let dir = scratch () in
  let lock = Filename.concat (Filename.concat dir "conf") "mesh.json.lock" in
  let other () =
    let fd = Unix.openfile lock [ Unix.O_RDWR ] 0 in
    Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> flock_try fd)
  in
  let inside = Lifecycle_files.with_flock lock (fun () -> other ()) in
  Alcotest.(check bool) "held while f runs" false inside;
  Alcotest.(check bool) "released after" true (other ());
  (match Lifecycle_files.with_flock lock (fun () -> failwith "boom") with
  | () -> Alcotest.fail "the exception is lost"
  | exception Failure _ -> ());
  Alcotest.(check bool) "released after an exception" true (other ());
  (* no lock file can be made: f still runs, without the file lock *)
  let blocked = Filename.concat dir "file" in
  write blocked "";
  Alcotest.(check int) "runs unlocked" 7 (Lifecycle_files.with_flock (Filename.concat blocked "x.lock") (fun () -> 7))

let conversation () =
  let dir = scratch () in
  let conf = Lifecycle_stores.conf_dir dir in
  let rename =
    [ ("name", `String "s1"); ("created", `Float 1700000000.5); ("old", `Null); ("new", `String "Chosen") ]
  in
  (match Lifecycle_stores.conversation conf ~op:"rename" rename with
  | Ok (Lifecycle_stores.Result _) -> ()
  | Ok Lifecycle_stores.Registry_unreadable -> Alcotest.fail "a fresh registry is readable"
  | Error e -> Alcotest.fail e);
  let registry = Filename.concat dir "conversation-names.json" in
  Alcotest.(check bool) "recorded" true (Astring_like.contains (read registry) "Chosen");
  write registry "{not json";
  (match Lifecycle_stores.conversation conf ~op:"rename" rename with
  | Ok Lifecycle_stores.Registry_unreadable -> ()
  | Ok (Lifecycle_stores.Result _) -> Alcotest.fail "a corrupt registry is not written"
  | Error e -> Alcotest.fail e);
  Alcotest.(check string) "preserved" "{not json" (read registry);
  match Lifecycle_stores.conversation conf ~op:"no-such-op" [] with
  | Error _ -> ()
  | Ok _ -> Alcotest.fail "a refused request is the helper's RuntimeError"

let respawn_snapshot () =
  let dir = scratch () in
  let cleanup () =
    Array.iter (fun name -> Unix.unlink (Filename.concat dir name)) (Sys.readdir dir);
    Unix.rmdir dir
  in
  Fun.protect ~finally:cleanup @@ fun () ->
  let conf = Lifecycle_stores.conf_dir dir in
  let file = "sessions-snapshot.json" in
  let snapshot = Filename.concat dir file in
  let record ~now session_id =
    let agent = `Assoc [ ("type", `String "claude"); ("session_id", `String session_id) ] in
    let row = `Assoc [ ("name", `String "a"); ("created", `Float 1.0); ("cwd", `String dir); ("agent", agent) ] in
    let answer = Respawn_snapshot.Answered { mesh = [ row ]; seen = None; host = `String "100:5" } in
    let _, saved = Lifecycle_stores.Respawn.record conf answer ~now in
    Alcotest.(check bool) "snapshot durable" true saved
  in
  let check_private ~session_id =
    Alcotest.(check int) "mode 0600" 0o600 (Unix.stat snapshot).st_perm;
    Alcotest.(check (list string)) "no temporary file left" [ file ] (Array.to_list (Sys.readdir dir));
    let open Yojson.Safe.Util in
    match Yojson.Safe.from_string (read snapshot) |> member "live" |> to_list with
    | [ entry ] ->
        Alcotest.(check string) "saved conversation" session_id (entry |> member "agent" |> member "session_id" |> to_string)
    | _ -> Alcotest.fail "expected one live session"
  in
  record ~now:10. "0abcdefgh";
  check_private ~session_id:"0abcdefgh";
  (* Give an unnecessary write a different timestamp without a sleep. *)
  Unix.utimes snapshot 86400. 86400.;
  let before = Unix.stat snapshot in
  record ~now:11. "0abcdefgh";
  let after = Unix.stat snapshot in
  Alcotest.(check int) "unchanged inode" before.st_ino after.st_ino;
  Alcotest.(check (float 0.)) "unchanged mtime" before.st_mtime after.st_mtime;
  record ~now:12. "1abcdefgh";
  check_private ~session_id:"1abcdefgh"

let () =
  Alcotest.run "front_lifecycle"
    [
      ( "files",
        [
          Alcotest.test_case "read_text" `Quick read_text;
          Alcotest.test_case "atomic_write" `Quick atomic_write;
          Alcotest.test_case "with_flock" `Quick with_flock;
        ] );
      ( "stores",
        [
          Alcotest.test_case "conversation names" `Quick conversation;
          Alcotest.test_case "private stable respawn snapshot" `Quick respawn_snapshot;
        ] );
    ]
