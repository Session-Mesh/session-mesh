(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Evidence = Mesh_first_interaction
open Evidence
module Input = Mesh_pty_support.Mesh_pty_input

let nonce = String.make 32 'a'
let revision = String.make 64 'b'
let sid = "aabb0000-1111-4222-8333-444444444444"
let meta empty = `Assoc [("nonce", `String nonce); ("account", `String "orchard");
  ("account_context_revision", `String revision); ("known_agent", `String "claude");
  ("first_interaction_sid", `String sid); ("first_interaction_empty", `Bool empty)]
let entry = `Assoc [("name", `String "notes"); ("created", `Float 12.5);
  ("cwd", `String "/work"); ("account", `String "orchard");
  ("account_context_revision", `String revision); ("first_interaction_nonce", `String nonce);
  ("agent", `Assoc [("type", `String "claude"); ("session_id", `String sid)])]

let change key value = function
  | `Assoc fields -> `Assoc ((key, value) :: List.remove_assoc key fields)
  | _ -> assert false

let with_journal empty f =
  let directory = Test_scratch.private_directory "interaction-" in
  let file = Filename.concat directory ("first-interaction-" ^ nonce) in
  Fun.protect
    ~finally:(fun () -> (try Unix.unlink file with Unix.Unix_error _ -> ()); Unix.rmdir directory)
    (fun () ->
      let evidence = Option.get (Evidence.create ~directory ~name:"notes" ~cwd:"/work"
          ~created:12.5 (meta empty)) in
      f ~directory ~file evidence)

let check expected actual = Alcotest.(check bool) "evidence state" true (actual = expected)

let stale () = with_journal true (fun ~directory ~file evidence ->
  let read = Evidence.read ~directory in
  check Empty (read entry);
  List.iter (fun (key, value) -> check Unknown (read (change key value entry)))
    [ "created", `Float 13.; "name", `String "other"; "cwd", `String "/elsewhere";
      "account", `String "garden"; "account_context_revision", `String (String.make 64 'c');
      "first_interaction_nonce", `Null;
      "agent", `Assoc [("type", `String "claude"); ("session_id", `String "wrong")] ];
  Evidence.before_input evidence;
  check Unknown (read entry);
  Evidence.after_input evidence;
  check Interacted (read entry);
  Out_channel.with_open_bin file (fun file -> output_string file "{");
  check Unknown (read entry);
  Unix.unlink file;
  check Unknown (read entry))

let initial_prompt () = with_journal false (fun ~directory ~file:_ evidence ->
  check Unknown (Evidence.read ~directory entry);
  Evidence.after_input evidence;
  check Interacted (Evidence.read ~directory entry))

let read_only () = with_journal true (fun ~directory ~file _evidence ->
  Unix.chmod file 0o400;
  check Unknown (Evidence.read ~directory entry);
  Alcotest.(check bool) "observed activity revokes an unwritable journal" true
    (Evidence.revoke ~confirmed:true ~directory ~name:"notes" ~created:12.5 ~nonce ());
  Alcotest.(check bool) "no empty evidence can return" true
    (Evidence.read ~directory entry <> Empty))

let admitted () = with_journal true (fun ~directory ~file:_ evidence ->
  let queue = Input.create ~before_input:(fun () -> Evidence.before_input evidence; true) "notes" in
  Alcotest.(check bool) "launch admitted" true (Input.enqueue ~launch:true queue "claude\r");
  Alcotest.(check bool) "terminal report admitted" true (Input.enqueue queue "\x1b[I");
  check Empty (Evidence.read ~directory entry);
  Alcotest.(check bool) "conditional data acknowledged" true
    (Input.enqueue ~current:(fun () -> true) queue "first prompt\r");
  (* No writer exists in this test: acknowledgement is already enough to
     withdraw empty evidence, even if the PTY host dies before delivery. *)
  check Unknown (Evidence.read ~directory entry);
  Input.close queue)

let () = Alcotest.run "first interaction" [
  "journal", [Alcotest.test_case "exact incarnation and incomplete journal" `Quick stale;
              Alcotest.test_case "initial prompt" `Quick initial_prompt;
              Alcotest.test_case "unwritable journal" `Quick read_only;
              Alcotest.test_case "acknowledgement before writer" `Quick admitted] ]
