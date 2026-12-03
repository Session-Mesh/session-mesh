(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let rec remove_tree path =
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Array.iter
        (fun name -> remove_tree (Filename.concat path name))
        (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ()

let with_wake_directory f =
  let root = Test_scratch.private_directory "claude-sweep-" in
  Fun.protect ~finally:(fun () -> remove_tree root) @@ fun () ->
  let wake = Filename.concat root "wake" in
  Unix.mkdir wake 0o700;
  Unix.chmod wake 0o700;
  f ~root ~wake

let socket_path directory nonce =
  let nonce =
    match Mesh_wake_types.Nonce.of_string nonce with
    | Some nonce -> nonce
    | None -> Alcotest.fail "invalid nonce fixture"
  in
  Filename.concat directory (Mesh_claude_wake.socket_name nonce)

let age_path path seconds =
  let timestamp = Unix.gettimeofday () -. seconds in
  Unix.utimes path timestamp timestamp

let bind ~age path =
  let fd = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Fun.protect
    ~finally:(fun () -> Unix.close fd)
    (fun () -> Unix.bind fd (Unix.ADDR_UNIX path));
  age_path path age

let entry_kind path =
  match Unix.lstat path with
  | stat -> Some stat.Unix.st_kind
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> None

let check_entry =
  let kind_label = function
    | Unix.S_SOCK -> "socket"
    | Unix.S_REG -> "regular file"
    | Unix.S_LNK -> "symlink"
    | Unix.S_DIR -> "directory"
    | _ -> "other"
  in
  let kind =
    Alcotest.testable
      (fun ppf kind -> Format.pp_print_string ppf (kind_label kind))
      ( = )
  in
  fun label expected path ->
    Alcotest.check (Alcotest.option kind) label expected (entry_kind path)

let write_file path text =
  Out_channel.with_open_bin path (fun output ->
      Out_channel.output_string output text)

let create directory clock =
  Claude_poster.create
    {
      directory;
      clock = (fun () -> !clock);
      confirm_seconds = 20.;
      send = (fun ~path:_ _ -> Alcotest.fail "a sweep must not send");
    }

let sweep_stale_sessions () =
  with_wake_directory @@ fun ~root ~wake ->
  let live_nonce = String.make 32 'a' in
  let live = socket_path wake live_nonce in
  let stale = socket_path wake (String.make 32 'b') in
  let young = socket_path wake (String.make 32 '0') in
  let outside = Filename.concat root "outside.sock" in
  let notes = Filename.concat wake "notes.txt" in
  let regular = Filename.concat wake (String.make 20 '0' ^ ".sock") in
  let link = Filename.concat wake (String.make 20 '1' ^ ".sock") in
  List.iter (bind ~age:3600.) [ live; stale; outside ];
  bind ~age:5. young;
  write_file notes "notes";
  write_file regular "regular file with a socket-shaped name";
  List.iter (fun path -> age_path path 3600.) [ notes; regular ];
  Unix.symlink outside link;
  let time = ref 1000. in
  let poster = create wake time in
  let check_removals = Alcotest.(check int) in
  check_removals "only the stale unlisted socket" 1
    (Claude_poster.sweep poster [ `String live_nonce ]);
  check_entry "listed old socket remains" (Some Unix.S_SOCK) live;
  check_entry "old unlisted socket is gone" None stale;
  check_entry "unlisted young socket remains" (Some Unix.S_SOCK) young;
  bind ~age:3600. stale;
  time := 1029.;
  check_removals "another sweep is throttled within 30 seconds" 0
    (Claude_poster.sweep poster []);
  check_entry "throttling preserves the recreated socket" (Some Unix.S_SOCK)
    stale;
  time := 1031.;
  check_removals "both old sockets are now unlisted" 2
    (Claude_poster.sweep poster [ `Null; `String "junk" ]);
  check_entry "old formerly listed socket is gone" None live;
  check_entry "old recreated socket is gone" None stale;
  check_entry "young socket still remains" (Some Unix.S_SOCK) young;
  check_entry "outside socket remains" (Some Unix.S_SOCK) outside;
  check_entry "link to outside socket remains" (Some Unix.S_LNK) link;
  Alcotest.(check string) "symlink target remains" outside (Unix.readlink link);
  Alcotest.(check string)
    "ordinary file bytes remain" "notes"
    (In_channel.with_open_bin notes In_channel.input_all);
  Alcotest.(check string)
    "socket-shaped regular file bytes remain"
    "regular file with a socket-shaped name"
    (In_channel.with_open_bin regular In_channel.input_all)

let sweep_unavailable_directory () =
  with_wake_directory @@ fun ~root:_ ~wake ->
  let stale = socket_path wake (String.make 32 'b') in
  bind ~age:3600. stale;
  Unix.chmod wake 0o755;
  let time = ref 1000. in
  Alcotest.(check int)
    "non-private directory is skipped" 0
    (Claude_poster.sweep (create wake time) []);
  check_entry "old socket in non-private directory remains" (Some Unix.S_SOCK)
    stale;
  Unix.chmod wake 0o700;
  let missing = Filename.concat wake "missing" in
  Alcotest.(check int)
    "missing directory is skipped" 0
    (Claude_poster.sweep (create missing time) []);
  check_entry "missing directory remains absent" None missing

let () =
  Alcotest.run "Claude poster socket sweep"
    [
      ( "sweep",
        [
          Alcotest.test_case "only old unlisted sockets after the throttle"
            `Quick sweep_stale_sessions;
          Alcotest.test_case "skip non-private and missing directories" `Quick
            sweep_unavailable_directory;
        ] );
    ]
