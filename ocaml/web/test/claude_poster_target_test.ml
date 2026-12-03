(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let with_private_directory f =
  let directory = Test_scratch.private_directory "claude-target-" in
  Fun.protect
    ~finally:(fun () ->
      Array.iter
        (fun name -> Unix.unlink (Filename.concat directory name))
        (Sys.readdir directory);
      Unix.rmdir directory)
    (fun () -> f directory)

let with_listener path f =
  let socket = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Fun.protect ~finally:(fun () -> Unix.close socket) (fun () ->
      Unix.bind socket (Unix.ADDR_UNIX path);
      Unix.listen socket 1;
      f ())

let private_socket_targets () =
  with_private_directory @@ fun directory ->
  with_private_directory @@ fun other_directory ->
  let nonce = String.make 32 'a' in
  let name =
    match Mesh_wake_types.Nonce.of_string nonce with
    | Some nonce -> Mesh_claude_wake.socket_name nonce
    | None -> Alcotest.fail "invalid nonce fixture"
  in
  let path = Filename.concat directory name in
  let other_path = Filename.concat other_directory name in
  let state_file = Filename.concat directory "wake-lines.json" in
  Out_channel.with_open_gen [ Open_wronly; Open_creat; Open_excl; Open_binary ]
    0o600 state_file (fun output ->
      Out_channel.output_string output {|{"version":1,"lines":[]}|});
  let sends = ref [] in
  let poster =
    Claude_poster.create
      {
        directory;
        clock = (fun () -> 1000.);
        confirm_seconds = 20.;
        send =
          (fun ~path text ->
            sends := (path, text) :: !sends;
            true);
      }
  in
  let check_target label expected =
    Alcotest.(check (option string)) label expected
      (Claude_poster.target poster (`String nonce))
  in
  let post path =
    Claude_poster.post poster ~name:"beta" ~created:(`Float 2.)
      ~notification_id:(String.make 32 'b') ~count:1
      (Some { path; turn = Some "done" })
  in
  let check_fallback label path =
    Alcotest.(check bool) label true (post path = None)
  in
  with_listener other_path (fun () ->
      check_fallback "socket in a different directory permits fallback"
        other_path;
      Unix.symlink other_path path;
      check_target "symbolic link is not selected" None;
      check_fallback "symbolic link permits fallback" path;
      Unix.unlink path);
  Out_channel.with_open_bin path (fun output ->
      Out_channel.output_string output "ordinary file");
  check_target "ordinary file is not selected" None;
  Unix.unlink path;
  with_listener path (fun () ->
      Unix.chmod directory 0o755;
      check_target "socket in a non-private directory is not selected" None;
      check_fallback "socket in a non-private directory permits fallback" path;
      Unix.chmod directory 0o700;
      Alcotest.(check (list (pair string string)))
        "no transport call for the rejected entries" [] !sends;
      check_target "socket in the private directory is selected" (Some path);
      Alcotest.(check bool) "valid delivery awaits confirmation" true
        (post path = Some (Claude_poster.Refused "not_confirmed"));
      Alcotest.(check (list (pair string string)))
        "transport gets one wake line for the valid socket"
        [ (path, Claude_poster.wake_line 1) ] !sends)

let () =
  Alcotest.run "Claude poster socket targets"
    [
      ( "select",
        [ Alcotest.test_case "use only private directory sockets" `Quick
            private_socket_targets ] );
    ]
