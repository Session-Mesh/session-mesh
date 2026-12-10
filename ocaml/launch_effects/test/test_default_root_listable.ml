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
  (* Find the filesystem's path-length boundary instead of assuming Linux PATH_MAX:
     the transcript path is rejected, while the root and its leaf remain usable. *)
  let name = "11111111-2222-3333-4444-555555555555.jsonl" in
  let below_root = "projects/proj" in
  let created = ref [] in
  let transcript_created = ref false in
  let leaf_for_cleanup = ref None in
  let probe_name = String.make (String.length (Filename.concat below_root name)) 'x' in
  if String.length probe_name > 255 then failwith "path probe exceeds NAME_MAX";
  let mkdir_tracked p =
    mkdir p;
    created := p :: !created
  in
  let too_long path =
    try
      ignore (Unix.stat path);
      failwith "expected a missing path while probing PATH_MAX"
    with
    | Unix.Unix_error (Unix.ENOENT, _, _) -> false
    | Unix.Unix_error (Unix.ENAMETOOLONG, _, _) -> true
  in
  let rec deepen root =
    (* Probe one missing component below an existing directory. Its length
       matches the transcript suffix, but stays below NAME_MAX. *)
    if too_long (Filename.concat root probe_name) then root
    else (
      let root = Filename.concat root (String.make 16 'r') in
      mkdir_tracked root;
      deepen root)
  in
  Fun.protect
    ~finally:(fun () ->
      Fun.protect
        ~finally:(fun () -> List.iter Unix.rmdir !created)
        (fun () ->
          match (!transcript_created, !leaf_for_cleanup) with
          | true, Some leaf ->
              let cwd = Sys.getcwd () in
              Unix.chdir leaf;
              Fun.protect ~finally:(fun () -> Unix.chdir cwd) (fun () -> Unix.unlink name)
          | _ -> ()))
    (fun () ->
      mkdir_tracked (Filename.concat base "long");
      let long_root = deepen (Filename.concat base "long") in
      let leaf = Filename.concat (Filename.concat long_root "projects") "proj" in
      leaf_for_cleanup := Some leaf;
      mkdir_tracked (Filename.concat long_root "projects");
      mkdir_tracked leaf;
      check "claude, a long root" true (listable "claude" long_root);
      (* Create and remove the transcript from its folder: its full path cannot be used. *)
      let in_leaf f =
        let cwd = Sys.getcwd () in
        Unix.chdir leaf;
        Fun.protect ~finally:(fun () -> Unix.chdir cwd) f
      in
      in_leaf (fun () ->
          let fd = Unix.openfile name [ Unix.O_WRONLY; Unix.O_CREAT ] 0o600 in
          transcript_created := true;
          Unix.close fd);
      let past_path_max = listable "claude" long_root in
      check "claude, a transcript past PATH_MAX" false past_path_max);
  print_endline "default_root_listable: ok"
