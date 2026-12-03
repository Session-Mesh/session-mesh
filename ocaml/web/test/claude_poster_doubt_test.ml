(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let loaded_doubt_ends_with_the_last_covered_incarnation () =
  let directory = Test_scratch.private_directory "claude-poster-doubt-" in
  Fun.protect ~finally:(fun () ->
      Array.iter
        (fun name -> Unix.unlink (Filename.concat directory name))
        (Sys.readdir directory);
      Unix.rmdir directory)
  @@ fun () ->
  let state = Filename.concat directory "wake-lines.json" in
  let now = 1000. in
  Out_channel.with_open_gen [ Open_wronly; Open_creat; Open_excl; Open_binary ]
    0o600 state (fun output ->
      Yojson.Safe.to_channel output
        (`Assoc
           [
             ("version", `Int 1);
             ("lines", `List []);
             ("doubt_before", `Float (now +. 1e9));
           ]));
  let load () =
    Claude_poster.create
      {
        directory;
        clock = (fun () -> now);
        confirm_seconds = 20.;
        send = (fun ~path:_ _ -> Alcotest.fail "loading must not send");
      }
  in
  let notification_id = String.make 32 'a' in
  let holds poster ~created =
    Claude_poster.holds poster ~name:"beta" ~created ~notification_id
  in
  let poster = load () in
  let check = Alcotest.(check bool) in
  check "an existing incarnation is held" true (holds poster ~created:2.);
  check "the load-time boundary is held" true (holds poster ~created:now);
  check "a later incarnation is free" false (holds poster ~created:(now +. 1.));
  Claude_poster.retain poster [ ("beta", 2.) ];
  check "a retained incarnation keeps the hold" true (holds poster ~created:2.);
  Claude_poster.retain poster [ ("beta", now) ];
  check "the last incarnation at the boundary keeps the hold" true
    (holds poster ~created:now);
  Claude_poster.retain poster [ ("gamma", now +. 5.) ];
  check "only later incarnations remain, so the hold clears" false
    (holds poster ~created:2.);
  let stored = Yojson.Safe.from_file state |> Yojson.Safe.Util.to_assoc in
  check "the saved file has no doubt cutoff" false
    (List.mem_assoc "doubt_before" stored);
  check "the old hold stays clear after reload" false
    (holds (load ()) ~created:2.)

let () =
  Alcotest.run "Claude poster persisted doubt"
    [
      ( "retain",
        [
          Alcotest.test_case "bound a loaded cutoff and retire its last hold"
            `Quick loaded_doubt_ends_with_the_last_covered_incarnation;
        ] );
    ]
