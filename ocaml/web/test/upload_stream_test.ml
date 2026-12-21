(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let test () =
  let cache_dir = Test_scratch.private_directory "upload-" in
  let dir = Upload_store.dir ~cache_dir in
  let now = Unix.time () and log = ignore and day = "day" in
  let folder = Filename.concat (Upload_store.dir_path dir) day in
  Fun.protect ~finally:(fun () ->
      Array.iter (fun name -> Unix.unlink (Filename.concat folder name)) (Sys.readdir folder);
      Unix.rmdir folder;
      Unix.rmdir (Upload_store.dir_path dir);
      Unix.rmdir cache_dir)
  @@ fun () ->
  let name = Upload_store.sanitize "note.md" in
  let original = Upload_store.store dir ~day ~now ~log name "old" in
  let start () = Upload_store.begin_upload dir ~day name ~size:3 in
  let first = start () in
  Upload_store.append first "a";
  Alcotest.check_raises "partial" (Invalid_argument "upload incomplete")
    (fun () -> ignore (Upload_store.commit first ~now ~log));
  Upload_store.abort first;
  Upload_store.abort first;
  Alcotest.(check int) "cancelled" 1 (Array.length (Sys.readdir folder));
  let withdrawn = start () in
  Upload_store.append withdrawn "xyz";
  let attempts = ref 0 in
  let publish link =
    incr attempts;
    if !attempts = 1 then link () else invalid_arg "upload no longer current"
  in
  Alcotest.check_raises "withdrawn after first name collision"
    (Invalid_argument "upload no longer current")
    (fun () -> ignore (Upload_store.commit_guarded withdrawn ~publish ~now ~log));
  Alcotest.(check int) "one check per link attempt" 2 !attempts;
  Alcotest.(check int) "no second link or staging file" 1 (Array.length (Sys.readdir folder));
  let previous = Unix.umask 0o777 in
  let second = Fun.protect ~finally:(fun () -> ignore (Unix.umask previous)) start in
  Upload_store.append second "a";
  Upload_store.append second "\000b";
  let path = Upload_store.commit second ~now ~log in
  Upload_store.abort second;
  Alcotest.(check int) "no staging file" 2 (Array.length (Sys.readdir folder));
  Alcotest.(check string) "unique" "note-2.md" (Filename.basename path);
  Alcotest.(check int) "private" 0o600 (Unix.stat path).st_perm;
  let read path = In_channel.with_open_bin path In_channel.input_all in
  Alcotest.(check string) "original" "old" (read original);
  Alcotest.(check string) "bytes" "a\000b" (read path)

let () = Alcotest.run "upload" [ ("stream", [ Alcotest.test_case "storage" `Quick test ]) ]
