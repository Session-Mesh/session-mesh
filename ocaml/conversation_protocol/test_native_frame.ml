(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Mesh_native_frame: the MESH_MESH_HISTORY_CMD override (fsutil.native_frame)
   against helpers written as shell scripts. *)

let dir = Filename.temp_dir "native-frame-" ""

let script name body =
  let path = Filename.concat dir name in
  let oc = open_out_bin path in
  output_string oc ("#!/bin/sh\n" ^ body ^ "\n");
  close_out oc;
  Unix.chmod path 0o700;
  path

let read path = In_channel.with_open_bin path In_channel.input_all

let exchange ?(flag = "--conversation-names") command =
  Mesh_native_frame.exchange ~command ~flag ~what:"conversation-name" ~conf_dir:dir
    {|{"version":1,"op":"list"}|}

let error = Alcotest.(result reject string)

let test_source () =
  let source value = Mesh_native_frame.source ~getenv:(fun _ -> value) in
  let helper = script "plain" "exit 0" in
  Alcotest.(check bool) "unset" true (source None = Mesh_native_frame.In_process);
  Alcotest.(check bool) "a file" true (source (Some helper) = Mesh_native_frame.Command helper);
  Alcotest.(check bool) "relative" true (source (Some "plain") = Mesh_native_frame.Missing);
  Alcotest.(check bool) "empty" true (source (Some "") = Mesh_native_frame.Missing);
  Alcotest.(check bool) "a folder" true (source (Some dir) = Mesh_native_frame.Missing);
  Alcotest.(check bool) "missing" true
    (source (Some (Filename.concat dir "none")) = Mesh_native_frame.Missing)

(* what server.py gives the helper: its frame, [command; flag], "/", and only
   three variables; the lifeline names a descriptor it inherited *)
let test_frame_and_environment () =
  let seen = Filename.concat dir "seen" in
  let helper =
    script "witness"
      (Printf.sprintf
         {|{ cat; echo "$# $1"; pwd;
  if [ -r /proc/$$/environ ]; then tr '\000' '\n' < /proc/$$/environ | cut -d= -f1 | sort | tr '\n' ' '; echo;
  else echo unknown; fi;
  fd=${MESH_CONVERSATION_LIFELINE%%%%:*}; [ -e /proc/self/fd/$fd ] || [ -e /dev/fd/$fd ] && echo inherited; } > '%s'
echo '{"version":1,"result":[]}'|}
         seen)
  in
  let reply = exchange helper in
  Alcotest.(check bool) "the reply" true
    (reply = Ok (`Assoc [ ("version", `Int 1); ("result", `List []) ]));
  let lines = String.split_on_char '\n' (read seen) in
  Alcotest.(check (list string)) "frame, arguments, folder"
    [ {|{"version":1,"op":"list"}|}; "1 --conversation-names"; "/" ]
    (List.filteri (fun i _ -> i < 3) lines);
  (* the environment the shell started with, where /proc shows it *)
  if List.nth lines 3 <> "unknown" then
    Alcotest.(check string) "variables" "MESH_CONF_DIR MESH_CONVERSATION_LIFELINE PATH " (List.nth lines 3);
  if Sys.file_exists "/proc/self/fd" || Sys.file_exists "/dev/fd" then
    Alcotest.(check string) "the lifeline is inherited" "inherited" (List.nth lines 4)

let test_refusals () =
  Alcotest.check error "another version"
    (Error "incompatible mesh-history conversation-name response")
    (exchange (script "v2" {|cat >/dev/null; echo '{"version":2,"result":null}'|}));
  Alcotest.check error "a string version"
    (Error "incompatible mesh-history conversation-name response")
    (exchange (script "vs" {|cat >/dev/null; echo '{"version":"1","result":null}'|}));
  Alcotest.check error "no lifeline"
    (Error "mesh-history conversation-name lifetime signal unavailable")
    (exchange (script "e75" "cat >/dev/null; exit 75"));
  Alcotest.check error "a failure"
    (Error "invalid mesh-history conversation-name response")
    (exchange (script "e1" {|cat >/dev/null; echo '{"version":1,"result":[]}'; exit 1|}));
  Alcotest.check error "two lines" (Error "invalid mesh-history conversation-name response")
    (exchange (script "two" {|cat >/dev/null; printf '{"version":1}\n{}\n'|}));
  Alcotest.check error "no newline" (Error "invalid mesh-history conversation-name response")
    (exchange (script "nonl" {|cat >/dev/null; printf '{"version":1}'|}));
  Alcotest.check error "not JSON" (Error "invalid mesh-history conversation-name response")
    (exchange (script "text" "cat >/dev/null; echo hello"))

let test_missing_override () =
  let getenv = function "MESH_MESH_HISTORY_CMD" -> Some "relative" | _ -> None in
  Alcotest.check error "the registry"
    (Error "mesh-history with conversation-name support is required")
    (Mesh_native_frame.conversation ~getenv ~conf_dir:dir (`Assoc []));
  Alcotest.(check (option string)) "the whiteboard" None
    (Mesh_native_frame.board ~getenv ~conf_dir:dir ~in_process:(fun f -> Some f) "{}")

let test_override_per_frame () =
  let override = ref None in
  let getenv name =
    Alcotest.(check string) "override key" "MESH_MESH_HISTORY_CMD" name;
    !override
  in
  let board () =
    Mesh_native_frame.board ~getenv ~conf_dir:dir ~in_process:(fun f -> Some f) "{}"
  in
  Alcotest.(check (option string)) "unset" (Some "{}") (board ());
  override := Some "";
  Alcotest.(check (option string)) "empty override refused" None (board ())

let test_board () =
  let helper = script "board" {|[ "$1" = --board-store ] && cat >/dev/null && echo '{"version":1,"result":7}'|} in
  let getenv = function "MESH_MESH_HISTORY_CMD" -> Some helper | _ -> None in
  Alcotest.(check (option string)) "through the helper" (Some {|{"version":1,"result":7}|})
    (Mesh_native_frame.board ~getenv ~conf_dir:dir ~in_process:(fun _ -> None) "{}");
  Alcotest.(check (option string)) "in process without the override" (Some "{}")
    (Mesh_native_frame.board ~getenv:(fun _ -> None) ~conf_dir:dir ~in_process:(fun f -> Some f) "{}")

(* a helper may write the members of the unreadable reply in either order *)
let test_registry_unreadable () =
  let unreadable text = Mesh_native_frame.registry_unreadable (Yojson.Safe.from_string text) in
  Alcotest.(check bool) "version first" true (unreadable {|{"version":1,"error":"registry_unreadable"}|});
  Alcotest.(check bool) "error first" true (unreadable {|{"error":"registry_unreadable","version":1}|});
  Alcotest.(check bool) "another error" false (unreadable {|{"error":"other","version":1}|});
  Alcotest.(check bool) "another version" false (unreadable {|{"error":"registry_unreadable","version":2}|});
  Alcotest.(check bool) "a member more" false
    (unreadable {|{"error":"registry_unreadable","version":1,"result":[]}|});
  Alcotest.(check bool) "a result" false (unreadable {|{"version":1,"result":[]}|})

let () =
  Alcotest.run "native_frame"
    [
      ( "override",
        [
          Alcotest.test_case "source" `Quick test_source;
          Alcotest.test_case "frame and environment" `Quick test_frame_and_environment;
          Alcotest.test_case "refusals" `Quick test_refusals;
          Alcotest.test_case "missing override" `Quick test_missing_override;
          Alcotest.test_case "override per frame" `Quick test_override_per_frame;
          Alcotest.test_case "whiteboard" `Quick test_board;
          Alcotest.test_case "unreadable registry" `Quick test_registry_unreadable;
        ] );
    ]
