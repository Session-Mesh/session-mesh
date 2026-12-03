(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let retain_valid_lines () =
  let directory = Test_scratch.private_directory "claude-poster-state-" in
  Fun.protect ~finally:(fun () ->
      Array.iter
        (fun name -> Unix.unlink (Filename.concat directory name))
        (Sys.readdir directory);
      Unix.rmdir directory)
  @@ fun () ->
  let state = Filename.concat directory "wake-lines.json" in
  let id = String.make 32 'a' in
  let line ~name ~id ~status =
    `Assoc
      [
        ("name", `String name);
        ("created", `Float 2.);
        ("id", `String id);
        ("at", `Float 1.);
        ("state", status);
      ]
  in
  let valid = line ~name:"beta" ~id ~status:(`String "unconfirmed") in
  let lines =
    [
      line ~name:"x" ~id:"y" ~status:(`List [ `String "unhashable" ]);
      `String "text";
      `Assoc [ ("name", `String "beta") ];
      line ~name:"gamma" ~id ~status:(`String "delivered");
      valid;
    ]
  in
  Out_channel.with_open_gen [ Open_wronly; Open_creat; Open_excl; Open_binary ]
    0o600 state (fun output ->
      Yojson.Safe.to_channel output
        (`Assoc [ ("version", `Int 1); ("lines", `List lines) ]));
  let load () =
    Claude_poster.create
      {
        directory;
        clock = (fun () -> 1000.);
        confirm_seconds = 20.;
        send = (fun ~path:_ _ -> Alcotest.fail "loading must not send");
      }
  in
  let check_lines label poster =
    Alcotest.(check (list (pair string (float 0.))))
      label
      [ ("beta", 2.) ]
      (Claude_poster.unconfirmed poster);
    Alcotest.(check bool)
      "valid batch stays held" true
      (Claude_poster.holds poster ~name:"beta" ~created:2. ~notification_id:id)
  in
  check_lines "only the valid line is loaded" (load ());
  let saved = Yojson.Safe.from_file state in
  let json = Alcotest.testable Yojson.Safe.pp Yojson.Safe.equal in
  Alcotest.check json "only the valid line is persisted" (`List [ valid ])
    (Yojson.Safe.Util.member "lines" saved);
  Alcotest.check json "damage records the doubt cutoff" (`Float 1000.)
    (Yojson.Safe.Util.member "doubt_before" saved);
  check_lines "the valid line survives another load" (load ())

let () =
  Alcotest.run "Claude poster state"
    [
      ( "load",
        [
          Alcotest.test_case "keep valid lines from mixed state" `Quick
            retain_valid_lines;
        ] );
    ]
