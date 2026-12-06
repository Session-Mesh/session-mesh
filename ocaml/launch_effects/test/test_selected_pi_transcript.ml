(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Restore_launch.selected_pi_transcript (server._selected_pi_transcript): a Pi
   --session path is admitted for a profile only when it is the one v3
   transcript of its id inside the profile's session folder. *)

let check name expected actual =
  if expected <> actual then (
    Printf.eprintf "FAIL %s: expected %b\n" name expected;
    exit 1)

let write path text =
  let oc = open_out_bin path in
  output_string oc text;
  close_out oc

let header id = Printf.sprintf {|{"type":"session","version":3,"id":"%s","cwd":"/"}|} id ^ "\n"

let () =
  let base = Filename.temp_dir "selected-pi-" "" in
  let sessions = Filename.concat base "sessions" and outside = Filename.concat base "outside" in
  Unix.mkdir sessions 0o700;
  Unix.mkdir outside 0o700;
  let selected path = Restore_launch.selected_pi_transcript ~environ:[ ("HOME", base) ] ~home:base path sessions in
  let id = "0193f5c2-6d1e-7a8b-9c0d-1e2f3a4b5c6d" in
  let transcript = Filename.concat sessions "one.jsonl" in
  write transcript (header id);
  check "the transcript of the profile" true (selected transcript);
  check "a relative path" false (selected "sessions/one.jsonl");
  let away = Filename.concat outside "two.jsonl" in
  write away (header "0193f5c2-6d1e-7a8b-9c0d-1e2f3a4b5c6e");
  check "a transcript outside the folder" false (selected away);
  (* a link inside the folder that leads out of it *)
  let link = Filename.concat sessions "link.jsonl" in
  Unix.symlink away link;
  check "a link leaving the folder" false (selected link);
  Unix.unlink link;
  (* A link in the profile's folder to a transcript in a sibling folder whose
     name starts with the profile's: the folder comparison is by component, so
     neither the link nor the transcript is admitted. A string-prefix
     comparison would admit both. The containment check of
     selected_pi_transcript is never the only refusal: pi_session_path lists
     only the files of the folder whose real path stays inside it (server.py
     also keeps both checks). *)
  let sibling = sessions ^ "-other" in
  Unix.mkdir sibling 0o700;
  let beside = Filename.concat sibling "three.jsonl" in
  write beside (header "0193f5c2-6d1e-7a8b-9c0d-1e2f3a4b5c6f");
  let to_sibling = Filename.concat sessions "sibling.jsonl" in
  Unix.symlink beside to_sibling;
  check "a link to a sibling folder named like the profile" false (selected to_sibling);
  check "a transcript in a sibling folder named like the profile" false (selected beside);
  Unix.unlink to_sibling;
  let bad = Filename.concat sessions "bad.jsonl" in
  write bad "{\"type\":\"session\",\"version\":2,\"id\":\"x\",\"cwd\":\"/\"}\n";
  check "not a v3 header" false (selected bad);
  check "a missing file" false (selected (Filename.concat sessions "missing.jsonl"));
  (* two transcripts of the same id: neither is unique *)
  write (Filename.concat sessions "copy.jsonl") (header id);
  check "an id held twice" false (selected transcript);
  print_endline "selected_pi_transcript: ok"
