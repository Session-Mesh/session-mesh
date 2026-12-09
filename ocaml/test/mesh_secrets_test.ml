(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The helpers of the mesh's secrets: pathlib's mkdir and
   secrets.token_urlsafe. *)

let rec remove path =
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Unix.chmod path 0o700;
      Array.iter (fun name -> remove (Filename.concat path name)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ()

let with_directory f =
  let directory = Test_scratch.private_directory "mesh-secrets-" in
  Fun.protect ~finally:(fun () -> remove directory) (fun () -> f directory)

let mode path = (Unix.stat path).Unix.st_perm

let with_umask mask f =
  let previous = Unix.umask mask in
  Fun.protect ~finally:(fun () -> ignore (Unix.umask previous)) f

let test_parents () =
  with_directory (fun root ->
      let leaf = Filename.concat root "a/b/c" in
      with_umask 0o022 (fun () -> Mesh_secrets.make_directory ~mode:0o700 leaf);
      Alcotest.(check int) "leaf at the mode given" 0o700 (mode leaf);
      Alcotest.(check int) "parents at the default mode" 0o755
        (mode (Filename.concat root "a/b"));
      Alcotest.(check int) "first parent too" 0o755 (mode (Filename.concat root "a")))

let test_existing_kept () =
  with_directory (fun root ->
      let leaf = Filename.concat root "kept" in
      Unix.mkdir leaf 0o755;
      Unix.chmod leaf 0o755;
      Mesh_secrets.make_directory ~mode:0o700 leaf;
      Alcotest.(check int) "existing directory's mode kept" 0o755 (mode leaf))

let test_under_a_file () =
  with_directory (fun root ->
      let file = Filename.concat root "file" in
      Out_channel.with_open_bin file (fun _ -> ());
      match Mesh_secrets.make_directory (Filename.concat file "below") with
      | () -> Alcotest.fail "a directory below a regular file was reported made"
      | exception Unix.Unix_error (Unix.ENOTDIR, _, _) -> ())

let test_encoding () =
  Alcotest.(check string) "empty" "" (Mesh_secrets.token_urlsafe "");
  Alcotest.(check string) "no padding" "AA" (Mesh_secrets.token_urlsafe "\x00");
  Alcotest.(check string) "URL-safe alphabet" "-_8" (Mesh_secrets.token_urlsafe "\xfb\xff");
  Alcotest.(check string) "24 bytes of 0xff: 32 characters" (String.make 32 '_')
    (Mesh_secrets.token_urlsafe (String.make 24 '\xff'))

let test_urandom () =
  let a = Mesh_secrets.urandom 24 and b = Mesh_secrets.urandom 24 in
  Alcotest.(check int) "24 bytes" 24 (String.length a);
  Alcotest.(check bool) "two draws differ" true (a <> b);
  Alcotest.(check int) "secrets.token_urlsafe(18): 24 characters" 24
    (String.length (Mesh_secrets.token_urlsafe (Mesh_secrets.urandom 18)))

let () =
  Alcotest.run "mesh_secrets"
    [
      ( "make_directory",
        [
          Alcotest.test_case "missing parents" `Quick test_parents;
          Alcotest.test_case "existing directory kept" `Quick test_existing_kept;
          Alcotest.test_case "below a regular file" `Quick test_under_a_file;
        ] );
      ( "token_urlsafe",
        [
          Alcotest.test_case "encoding" `Quick test_encoding;
          Alcotest.test_case "urandom" `Quick test_urandom;
        ] );
    ]
