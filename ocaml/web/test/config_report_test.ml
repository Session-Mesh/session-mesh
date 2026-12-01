(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* release_identity() of GET /api/config: the release folder and its
   bundle.json. The expected values are server.release_identity()'s for the
   same layouts (ROOT replaced, Python 3.12); the end-to-end comparison in
   tests/web-front-config-differential.test.ts sees a source checkout only. *)

let layouts =
  [
    (* folder holding app/, bundle.json (None: absent), app/.git, expected *)
    ( "V1.2.3",
      Some {|{"source_revision": "abcdef12"}|},
      false,
      {|{"release":null,"revision":"abcdef12"}|} );
    ("c1", None, true, {|{"release":"development","revision":null}|});
    ("c2", None, false, {|{"release":null,"revision":null}|});
    ("c6", Some "[1]", true, {|{"release":"development","revision":null}|});
    ("c7", Some "{oops", false, {|{"release":null,"revision":null}|});
    ( "release-x",
      Some {|{"source_revision": "abc1234"}|},
      false,
      {|{"release":null,"revision":"abc1234"}|} );
    ("v0.2", Some "{}", false, {|{"release":null,"revision":null}|});
    ( "v0.2.0",
      Some {|{"source_revision": "0123456789abcdef0123456789abcdef01234567"}|},
      false,
      {|{"release":"v0.2.0","revision":"0123456789ab"}|} );
    ( "v0.2.0-nightly.20261129.2",
      Some {|{"source_revision": "ABCDEF1234"}|},
      false,
      {|{"release":"v0.2.0-nightly.20261129.2","revision":null}|} );
    ("v1.2.3", Some "{}", false, {|{"release":"v1.2.3","revision":null}|});
    ( "v1.2.3-",
      Some {|{"source_revision": 5}|},
      false,
      {|{"release":null,"revision":null}|} );
    ( "v1.2.3-rc.1",
      Some {|{"source_revision": "zz", "source_revision": "abcdef1"}|},
      false,
      {|{"release":"v1.2.3-rc.1","revision":"abcdef1"}|} );
  ]

let write path text =
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

let release () =
  let root = Filename.temp_dir "config-report-" "" in
  Fun.protect ~finally:(fun () ->
      ignore (Sys.command ("rm -rf " ^ Filename.quote root)))
  @@ fun () ->
  List.iter
    (fun (name, bundle, git, expected) ->
      let dir = Filename.concat root name in
      let app = Filename.concat dir "app" in
      Unix.mkdir dir 0o700;
      Unix.mkdir app 0o700;
      Option.iter (write (Filename.concat dir "bundle.json")) bundle;
      if git then write (Filename.concat app ".git") "";
      Alcotest.(check string)
        name expected
        (Yojson.Safe.to_string
           (Config_report.release_identity ~install_dir:app)))
    layouts;
  (* a bundle.json that is a folder: unreadable, as an OSError *)
  let dir = Filename.concat root "c13" in
  Unix.mkdir dir 0o700;
  Unix.mkdir (Filename.concat dir "app") 0o700;
  Unix.mkdir (Filename.concat dir "bundle.json") 0o700;
  Alcotest.(check string)
    "c13" {|{"release":null,"revision":null}|}
    (Yojson.Safe.to_string
       (Config_report.release_identity ~install_dir:(Filename.concat dir "app")))

let () =
  Alcotest.run "config_report"
    [ ("release", [ Alcotest.test_case "release identity" `Quick release ]) ]
