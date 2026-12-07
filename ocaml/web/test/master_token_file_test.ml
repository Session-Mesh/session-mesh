(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The token file mesh-web creates at start-up, as server.py's load_token:
   fresh, kept, tightened, a link left alone, never a temporary file left. *)

let scratch () =
  let dir = Filename.temp_dir "master-token-file-" "" in
  Unix.chmod dir 0o700;
  dir

let mode path = (Unix.lstat path).Unix.st_perm
let read path = In_channel.with_open_bin path In_channel.input_all
let no_warning m = Alcotest.failf "unexpected warning: %s" m

let leftovers dir =
  Sys.readdir dir |> Array.to_list
  |> List.filter (fun n -> String.length n > 6 && String.sub n 0 7 = ".token.")

let urlsafe_token text =
  String.length text = 33
  && text.[32] = '\n'
  && String.for_all
       (function 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '-' | '_' -> true | _ -> false)
       (String.sub text 0 32)

let ok = function Ok () -> () | Error m -> Alcotest.failf "ensure: %s" m

let test_fresh () =
  let conf = Filename.concat (scratch ()) "home/.config/session-mesh" in
  ok (Master_token_file.ensure ~warn:no_warning conf);
  let token = Filename.concat conf "token" in
  Alcotest.(check int) "directory 0700" 0o700 (mode conf);
  Alcotest.(check int) "token 0600" 0o600 (mode token);
  Alcotest.(check bool) "32 URL-safe characters and a newline" true (urlsafe_token (read token));
  Alcotest.(check bool) "parsed as a master token" true
    (Result.is_ok (Mesh_server_auth.Master_token.of_file_text (read token)));
  Alcotest.(check (list string)) "no temporary file" [] (leftovers conf)

let test_random_encoding () =
  let conf = scratch () in
  let random n = String.make n '\xff' in
  ok (Master_token_file.ensure ~random ~warn:no_warning conf);
  Alcotest.(check string) "token_urlsafe(24) of 0xff bytes"
    (String.make 32 '_' ^ "\n")
    (read (Filename.concat conf "token"))

let test_kept_and_tightened () =
  let conf = scratch () in
  let token = Filename.concat conf "token" in
  Out_channel.with_open_bin token (fun oc -> output_string oc "existing-token\n");
  Unix.chmod token 0o644;
  Unix.chmod conf 0o755;
  let inode = (Unix.stat token).Unix.st_ino in
  ok (Master_token_file.ensure ~warn:no_warning conf);
  Alcotest.(check string) "content kept" "existing-token\n" (read token);
  Alcotest.(check int) "same file" inode (Unix.stat token).Unix.st_ino;
  Alcotest.(check int) "token tightened" 0o600 (mode token);
  Alcotest.(check int) "directory tightened" 0o700 (mode conf)

let test_dangling_link () =
  let conf = scratch () in
  let token = Filename.concat conf "token" in
  Unix.symlink (Filename.concat conf "elsewhere") token;
  let warnings = ref [] in
  ok (Master_token_file.ensure ~warn:(fun m -> warnings := m :: !warnings) conf);
  Alcotest.(check bool) "the link is left" true
    ((Unix.lstat token).Unix.st_kind = Unix.S_LNK);
  Alcotest.(check bool) "nothing created through it" false
    (Sys.file_exists (Filename.concat conf "elsewhere"));
  Alcotest.(check int) "one warning (its mode)" 1 (List.length !warnings)

let test_two_starts () =
  let conf = scratch () in
  ok (Master_token_file.ensure ~warn:no_warning conf);
  let first = read (Filename.concat conf "token") in
  ok (Master_token_file.ensure ~warn:no_warning conf);
  Alcotest.(check string) "a second start keeps the token" first
    (read (Filename.concat conf "token"))

let test_conf_is_file () =
  let conf = Filename.concat (scratch ()) "not-a-directory" in
  Out_channel.with_open_bin conf (fun oc -> output_string oc "kept");
  (match Master_token_file.ensure ~warn:no_warning conf with
  | Ok () -> Alcotest.fail "expected an error for a file as configuration directory"
  | Error message ->
      Alcotest.(check bool) "error names token path" true
        (String.starts_with ~prefix:(Filename.concat conf "token") message));
  Alcotest.(check string) "file kept" "kept" (read conf)

(* A random source that cannot be opened or read, or ends early, on the
   token's 24 bytes or on the temporary name's 6: an Error naming the cause,
   no exception, and nothing written. *)
let test_random_failure () =
  let failing = [
    ("cannot be read", Sys_error "/dev/urandom: Permission denied", "/dev/urandom: Permission denied");
    ("ends early", End_of_file, "the random source ended before enough bytes");
  ] in
  List.iter
    (fun (label, failure, cause) ->
      List.iter
        (fun failing_size ->
          let conf = scratch () in
          let random n = if n = failing_size then raise failure else String.make n 'a' in
          match Master_token_file.ensure ~random ~warn:no_warning conf with
          | Ok () -> Alcotest.failf "%s (%d bytes): Ok" label failing_size
          | Error message ->
              Alcotest.(check string)
                (Printf.sprintf "%s (%d bytes)" label failing_size)
                ("cannot create the token: " ^ cause) message;
              Alcotest.(check (list string)) "nothing written" [] (Array.to_list (Sys.readdir conf)))
        [ 24; 6 ])
    failing

let () =
  Alcotest.run "master_token_file"
    [
      ( "ensure",
        [
          Alcotest.test_case "fresh directory" `Quick test_fresh;
          Alcotest.test_case "token_urlsafe encoding" `Quick test_random_encoding;
          Alcotest.test_case "existing token kept, modes tightened" `Quick
            test_kept_and_tightened;
          Alcotest.test_case "dangling link left alone" `Quick test_dangling_link;
          Alcotest.test_case "second start" `Quick test_two_starts;
          Alcotest.test_case "configuration is a file" `Quick test_conf_is_file;
          Alcotest.test_case "random source failure" `Quick test_random_failure;
        ] );
    ]
