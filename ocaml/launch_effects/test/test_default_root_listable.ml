(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Restore_launch.default_root_listable: true only when the default account's
   folder can be entered and the data folder and every folder of the
   transcript pattern can be listed. *)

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
    check "claude, data folder unreadable" false unreadable);
  print_endline "default_root_listable: ok"
