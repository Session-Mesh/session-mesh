(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Restore_launch.default_root_listable: true only when the default account's
   folder can be entered and listed, the data folder and every folder of the
   transcript pattern can be listed, and every entry of them inspected. *)

let check name expected actual =
  if expected <> actual then (
    Printf.eprintf "FAIL %s: expected %b\n" name expected;
    exit 1)

let mkdir p = Unix.mkdir p 0o700

let () =
  let base = Filename.temp_dir "default-root-" "" in
  let claude = Filename.concat base "claude" and codex = Filename.concat base "codex" in
  let listable kind root =
    let variable = if kind = "claude" then "CLAUDE_CONFIG_DIR" else "CODEX_HOME" in
    Restore_launch.default_root_listable ~environ:[ ("HOME", base); (variable, root) ] ~kind
  in
  mkdir claude;
  check "claude, no data folder" false (listable "claude" claude);
  mkdir (Filename.concat claude "projects");
  mkdir (Filename.concat claude "projects/proj");
  check "claude, listable" true (listable "claude" claude);
  check "another agent" false (listable "pi" claude);
  mkdir codex;
  List.iter (fun p -> mkdir (Filename.concat codex p)) [ "sessions"; "sessions/2026"; "sessions/2026/12"; "sessions/2026/12/02" ];
  check "codex, listable" true (listable "codex" codex);
  if Unix.getuid () <> 0 then (
    (* a folder of the pattern that cannot be listed *)
    let day = Filename.concat codex "sessions/2026/12/02" in
    Unix.chmod day 0o000;
    let unreadable = listable "codex" codex in
    Unix.chmod day 0o700;
    check "codex, a folder unreadable" false unreadable;
    let proj = Filename.concat claude "projects/proj" in
    Unix.chmod proj 0o000;
    (* the folder that would hold the transcript is listed too *)
    let unreadable = listable "claude" claude in
    Unix.chmod proj 0o700;
    check "claude, a project folder unreadable" false unreadable;
    Unix.chmod (Filename.concat claude "projects") 0o000;
    let unreadable = listable "claude" claude in
    Unix.chmod (Filename.concat claude "projects") 0o700;
    check "claude, data folder unreadable" false unreadable;
    (* a root that can be entered but not listed *)
    Unix.chmod claude 0o100;
    let unreadable = listable "claude" claude in
    Unix.chmod claude 0o700;
    check "claude, root not listable" false unreadable;
    (* links whose targets lie below a folder that cannot be entered: a project folder, and the
       transcript itself in the leaf folder *)
    let locked = Filename.concat base "locked" in
    mkdir locked;
    mkdir (Filename.concat locked "inner");
    let project_link = Filename.concat claude "projects/linked" in
    Unix.symlink (Filename.concat locked "inner") project_link;
    Unix.chmod locked 0o000;
    let unreadable = listable "claude" claude in
    Unix.chmod locked 0o700;
    Unix.unlink project_link;
    check "claude, a project folder link unreachable" false unreadable;
    let transcript_link = Filename.concat claude "projects/proj/sid.jsonl" in
    Unix.symlink (Filename.concat locked "sid.jsonl") transcript_link;
    Unix.chmod locked 0o000;
    let unreadable = listable "claude" claude in
    Unix.chmod locked 0o700;
    Unix.unlink transcript_link;
    check "claude, a transcript link unreachable" false unreadable;
    (* a dangling link is no transcript, not an error *)
    Unix.symlink (Filename.concat base "nowhere.jsonl") transcript_link;
    let dangling = listable "claude" claude in
    Unix.unlink transcript_link;
    check "claude, a dangling link" true dangling);
  (* a transcript whose full path is past PATH_MAX (4096 with its NUL on Linux) is listed but cannot be inspected *)
  let name = "11111111-2222-3333-4444-555555555555.jsonl" in
  let below_root = "projects/proj" in
  let created = ref [] in
  let mkdir_tracked p =
    mkdir p;
    created := p :: !created
  in
  let rec deepen root =
    let total = String.length (String.concat "/" [ root; below_root; name ]) in
    if total > 4100 then root
    else (
      let root = Filename.concat root (String.make (max 1 (min 200 (4100 - total))) 'r') in
      mkdir_tracked root;
      deepen root)
  in
  mkdir_tracked (Filename.concat base "long");
  let long_root = deepen (Filename.concat base "long") in
  let leaf = Filename.concat long_root below_root in
  mkdir_tracked (Filename.concat long_root "projects");
  mkdir_tracked leaf;
  check "claude, a long root" true (listable "claude" long_root);
  (* the transcript is created and removed from its folder: its full path cannot be used *)
  let in_leaf f =
    let cwd = Sys.getcwd () in
    Unix.chdir leaf;
    Fun.protect ~finally:(fun () -> Unix.chdir cwd) f
  in
  in_leaf (fun () -> Unix.close (Unix.openfile name [ Unix.O_WRONLY; Unix.O_CREAT ] 0o600));
  let past_path_max = listable "claude" long_root in
  in_leaf (fun () -> Unix.unlink name);
  List.iter Unix.rmdir !created;
  check "claude, a transcript past PATH_MAX" false past_path_max;
  print_endline "default_root_listable: ok"
