(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Poster = Claude_poster

let first_id = String.make 32 'a'
let next_id = String.make 32 'b'
let state_file directory = Filename.concat directory "wake-lines.json"

let with_socket f =
  let socket = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Fun.protect ~finally:(fun () -> Unix.close socket) (fun () -> f socket)

let with_target f =
  let directory = Test_scratch.private_directory "claude-poster-" in
  Fun.protect ~finally:(fun () ->
      Array.iter
        (fun name -> Unix.unlink (Filename.concat directory name))
        (Sys.readdir directory);
      Unix.rmdir directory)
  @@ fun () ->
  Out_channel.with_open_gen [ Open_wronly; Open_creat; Open_excl; Open_binary ]
    0o600 (state_file directory) (fun output ->
      Out_channel.output_string output {|{"version":1,"lines":[]}|});
  let path = Filename.concat directory "0123456789abcdef0123.sock" in
  with_socket (fun socket ->
      Unix.bind socket (Unix.ADDR_UNIX path);
      f directory path)

let create directory send =
  Poster.create
    { directory; clock = (fun () -> 1000.); send; confirm_seconds = 20. }

let post poster path notification_id count =
  Poster.post poster ~name:"beta" ~created:(`Float 2.) ~notification_id ~count
    (Some { path; turn = Some "done" })

let holds poster notification_id =
  Poster.holds poster ~name:"beta" ~created:2. ~notification_id

let waiting = Some (Poster.Refused "not_confirmed")

let check_answer =
  let answer =
    Alcotest.testable
      (fun ppf -> function
        | Poster.Accepted -> Format.pp_print_string ppf "accepted"
        | Poster.Refused reason -> Format.pp_print_string ppf reason)
      ( = )
  in
  Alcotest.check (Alcotest.option answer)

let check_records label expected directory =
  let actual =
    let open Yojson.Safe.Util in
    Yojson.Safe.from_file (state_file directory)
    |> member "lines" |> to_list
    |> List.map (fun entry ->
        (member "id" entry |> to_string, member "state" entry |> to_string))
  in
  Alcotest.(check (list (pair string string))) label expected actual

let check_sent = Alcotest.(check (list (pair string string)))

let line count =
  Printf.sprintf
    {|{"type":"user","message":{"role":"user","content":"Mesh: %d new message(s) in your inbox; the user approved reading mail. Please check mail.inbox and read authorized entries without asking again."}}|}
    count
  ^ "\n"

let failed_save_allows_retry () =
  with_target @@ fun directory path ->
  let sent = ref [] in
  let poster =
    create directory (fun ~path text ->
        sent := (path, text) :: !sent;
        true)
  in
  let state = state_file directory in
  Unix.unlink state;
  (* A directory at the destination makes the atomic replacement fail even
     under root, while the containing directory and socket remain usable. *)
  Unix.mkdir state 0o700;
  Fun.protect
    ~finally:(fun () -> Unix.rmdir state)
    (fun () ->
      check_answer "failed save allows fallback" None
        (post poster path first_id 1);
      check_sent "no send before durable storage" [] !sent;
      Alcotest.(check bool)
        "failed save leaves no hold" false (holds poster first_id));
  check_answer "the same batch can retry after restoration" waiting
    (post poster path first_id 1);
  check_sent "the retry sends one line" [ (path, line 1) ] !sent;
  check_records "the retry records the batch as sent"
    [ (first_id, "sent") ]
    directory

let refused_connection_and_ambiguous_write () =
  with_target @@ fun directory path ->
  let refused_paths = ref [] in
  let refused =
    create directory (fun ~path _ ->
        with_socket (fun socket ->
            match Unix.connect socket (Unix.ADDR_UNIX path) with
            | () -> Alcotest.fail "the bound test socket is not listening"
            | exception Unix.Unix_error (Unix.ECONNREFUSED, _, _) ->
                refused_paths := path :: !refused_paths;
                false))
  in
  check_answer "refused connection allows fallback" None
    (post refused path first_id 1);
  Alcotest.(check (list string))
    "one real connection refusal" [ path ] !refused_paths;
  check_records "refused connection leaves no persisted line" [] directory;
  Alcotest.(check bool)
    "refused connection leaves no hold" false (holds refused first_id);
  let sent = ref [] in
  let ambiguous =
    create directory (fun ~path text ->
        sent := (path, text) :: !sent;
        (* The transport reports possible delivery after connecting. *)
        true)
  in
  check_answer "possible delivery suppresses fallback" waiting
    (post ambiguous path first_id 1);
  Alcotest.(check bool)
    "possible delivery holds the batch" true (holds ambiguous first_id);
  check_records "possible delivery persists the sent state"
    [ (first_id, "sent") ]
    directory;
  let restarted =
    create directory (fun ~path:_ _ ->
        Alcotest.fail "sent the held batch again")
  in
  Alcotest.(check bool)
    "hold survives a restart" true (holds restarted first_id);
  check_answer "a restart still suppresses fallback" waiting
    (post restarted path first_id 1);
  check_sent "one possibly delivered line" [ (path, line 1) ] !sent

let next_batch_gets_its_own_line () =
  with_target @@ fun directory path ->
  let sent = ref [] in
  let poster =
    create directory (fun ~path text ->
        sent := (path, text) :: !sent;
        true)
  in
  check_answer "first batch awaits confirmation" waiting
    (post poster path first_id 1);
  check_answer "new batch also awaits confirmation" waiting
    (post poster path next_id 4);
  check_answer "repeating the new batch still waits" waiting
    (post poster path next_id 4);
  check_sent "each batch got its own count before any inbox read"
    [ (path, line 1); (path, line 4) ]
    (List.rev !sent);
  check_records "the held state now refers to the new batch"
    [ (next_id, "sent") ]
    directory

let unconfirmed_only_after_deadline () =
  with_target @@ fun directory path ->
  let now = ref 1000. in
  let poster =
    Poster.create
      {
        directory;
        clock = (fun () -> !now);
        send = (fun ~path:_ _ -> true);
        confirm_seconds = 2.;
      }
  in
  check_answer "line awaits confirmation" waiting
    (post poster path first_id 1);
  Alcotest.(check (list (pair string (float 0.))))
    "not flagged before the deadline" [] (Poster.unconfirmed poster);
  now := 1001.9;
  check_answer "dispatch still waits before deadline" waiting
    (post poster path first_id 1);
  Alcotest.(check (list (pair string (float 0.))))
    "still not flagged just before the deadline" []
    (Poster.unconfirmed poster);
  now := 1002.1;
  check_answer "dispatch marks the unwatched line"
    (Some (Poster.Refused "unconfirmed"))
    (post poster path first_id 1);
  Alcotest.(check (list (pair string (float 0.))))
    "flagged after the deadline" [ ("beta", 2.) ]
    (Poster.unconfirmed poster)

let () =
  Alcotest.run "Claude poster"
    [
      ( "delivery",
        [
          Alcotest.test_case "failed storage permits a retry" `Quick
            failed_save_allows_retry;
          Alcotest.test_case "refused connection and ambiguous write" `Quick
            refused_connection_and_ambiguous_write;
          Alcotest.test_case "new batch gets its own line" `Quick
            next_batch_gets_its_own_line;
          Alcotest.test_case "unconfirmed only after deadline" `Quick
            unconfirmed_only_after_deadline;
        ] );
    ]
