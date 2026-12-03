(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Poster = Claude_poster

let rec remove_tree path =
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Array.iter
        (fun name -> remove_tree (Filename.concat path name))
        (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ()

let with_root run =
  let root = Test_scratch.private_directory "claude-poster-directory-" in
  Fun.protect ~finally:(fun () -> remove_tree root) (fun () -> run root)

let make_directory root mode =
  let directory = Filename.concat root "wake" in
  Unix.mkdir directory 0o700;
  Unix.chmod directory mode;
  directory

let seed_directory directory =
  let state = Filename.concat directory "wake-lines.json" in
  Out_channel.with_open_gen [ Open_wronly; Open_creat; Open_excl; Open_binary ]
    0o600 state (fun output ->
      Out_channel.output_string output {|{"version":1,"lines":[]}|});
  let path = Filename.concat directory "0123456789abcdef0123.sock" in
  let socket = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Fun.protect
    ~finally:(fun () -> Unix.close socket)
    (fun () -> Unix.bind socket (Unix.ADDR_UNIX path));
  path

let first_id = String.make 32 'a'
let next_id = String.make 32 'b'

let create directory clock send =
  Poster.create
    { directory; clock = (fun () -> !clock); confirm_seconds = 20.; send }

let post poster notification_id wake =
  Poster.post poster ~name:"beta" ~created:(`Float 2.) ~notification_id ~count:2
    wake

let holds poster ~created notification_id =
  Poster.holds poster ~name:"beta" ~created ~notification_id

let check_answer =
  let answer =
    Alcotest.testable
      (fun ppf -> function
        | Poster.Accepted -> Format.pp_print_string ppf "accepted"
        | Poster.Refused reason -> Format.pp_print_string ppf reason)
      ( = )
  in
  Alcotest.check (Alcotest.option answer)

type loss = Opened | Deleted

let private_directory_is_lost loss () =
  with_root @@ fun root ->
  let directory = make_directory root 0o700 in
  let path = seed_directory directory in
  let clock = ref 1000. in
  let sent = ref [] in
  let poster =
    create directory clock (fun ~path text ->
        sent := (path, text) :: !sent;
        true)
  in
  check_answer "one initial line awaits confirmation"
    (Some (Poster.Refused "not_confirmed"))
    (post poster first_id (Some { path; turn = Some "done" }));
  (match loss with
  | Opened -> Unix.chmod directory 0o755
  | Deleted -> remove_tree directory);
  clock := !clock +. 21.;
  List.iter
    (fun id ->
      Alcotest.(check bool)
        "old incarnation holds the batch" true
        (holds poster ~created:2. id);
      check_answer "held batch stays unconfirmed without a socket"
        (Some (Poster.Refused "unconfirmed")) (post poster id None))
    [ first_id; next_id ];
  Alcotest.(check (list (pair string (float 0.))))
    "the old incarnation is visible as unconfirmed"
    [ ("beta", 2.) ]
    (Poster.unconfirmed poster);
  Alcotest.(check bool)
    "a later incarnation is outside doubt" false
    (holds poster ~created:(!clock +. 1.) next_id);
  Alcotest.(check (list (pair string string)))
    "only the original line was sent"
    [ (path, Poster.wake_line 2) ]
    !sent

let never_private_allows_fallback () =
  with_root @@ fun root ->
  let opened = make_directory root 0o755 in
  let absent = Filename.concat root "absent" in
  let clock = ref 1000. in
  List.iter
    (fun (label, directory) ->
      let poster =
        create directory clock (fun ~path:_ _ ->
            Alcotest.fail "an unavailable directory never sends")
      in
      Alcotest.(check bool)
        (label ^ " leaves no hold")
        false
        (holds poster ~created:2. first_id);
      check_answer
        (label ^ " permits fallback")
        None
        (post poster first_id None))
    [ ("opened from the start", opened); ("absent from the start", absent) ]

let () =
  Alcotest.run "Claude poster directory history"
    [
      ( "post",
        [
          Alcotest.test_case "opened directory keeps the old hold" `Quick
            (private_directory_is_lost Opened);
          Alcotest.test_case "deleted directory keeps the old hold" `Quick
            (private_directory_is_lost Deleted);
          Alcotest.test_case "never-private directory permits fallback" `Quick
            never_private_allows_fallback;
        ] );
    ]
