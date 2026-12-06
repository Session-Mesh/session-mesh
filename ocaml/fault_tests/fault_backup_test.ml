(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The migration backup of the agent mailbox (Mesh_agent_mail.backup_before_migration)
   under an fsync that fails. The fsync of the backup copy is a ppx_hook point
   in the instrumented copy of the library built here (see dune). *)

module Mail = Hooked_agent_mail.Mesh_agent_mail
module Ids = Hooked_agent_mail.Mesh_mail_ids

let legacy = {|{"version":1,"messages":[]}|}

let identity =
  match
    Ids.Identity.of_json
      (`Assoc
        [ ("id", `String "reader"); ("created", `Float 1.0); ("agent", `String "claude") ])
  with
  | Some i -> i
  | None -> failwith "identity"

let temp_dir () =
  let dir = Filename.temp_file "mesh-fault" "" in
  Sys.remove dir;
  Unix.mkdir dir 0o700;
  dir

let rec remove_tree path =
  match (Unix.lstat path).st_kind with
  | Unix.S_DIR ->
      Array.iter (fun e -> remove_tree (Filename.concat path e)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Sys.remove path

(* A mailbox over a version-1 file, in a directory of its own. *)
let with_legacy_mailbox f =
  let dir = temp_dir () in
  Fun.protect
    ~finally:(fun () -> remove_tree dir)
    (fun () ->
      let file = Filename.concat dir "agent-mail.json" in
      Out_channel.with_open_bin file (fun oc -> output_string oc legacy);
      let mail =
        Mail.create
          {
            Mail.file;
            now = (fun () -> 1000.0);
            token = (fun () -> Ids.Hex32.of_string (String.make 32 'a') |> Option.get);
            offers = (fun () -> Some []);
          }
      in
      f ~dir ~file ~mail)

let read path = In_channel.with_open_bin path In_channel.input_all
let listing dir = List.sort compare (Array.to_list (Sys.readdir dir))
let inbox mail =
  Mail.Agent.inbox mail ~target:identity
    ~live:(Mail.Live.make ~listed_at:infinity [ identity ])

let eio _fd = raise (Unix.Unix_error (Unix.EIO, "fsync", ""))

(* The point is called once, on the temporary copy; the error it raises is the
   storage error, nothing is left under the final or the temporary name, the
   mailbox is as it was. *)
let test_failed_fsync_refuses () =
  with_legacy_mailbox (fun ~dir ~file ~mail ->
      let before = [ "agent-mail.json"; "agent-mail.json.lock" ] in
      let calls = ref 0 in
      let result =
        Mail.fsync_backup__hook_with
          ~pre:(fun _ -> incr calls)
          ~replacement:eio
          (fun () -> inbox mail)
      in
      (match result with
      | Error (Mail.Storage m) ->
          Alcotest.(check string)
            "the storage error" "Could not back up agent messages before migration" m
      | Error _ -> Alcotest.fail "another error"
      | Ok _ -> Alcotest.fail "the migration went through");
      Alcotest.(check int) "the point is reached once" 1 !calls;
      Alcotest.(check bool)
        "nothing under the final backup name" false
        (Sys.file_exists (file ^ ".v1.bak"));
      Alcotest.(check bool)
        "no temporary copy left" false
        (Sys.file_exists (file ^ ".v1.bak.tmp"));
      Alcotest.(check (list string)) "no other file left (only the lock file is created)" before (listing dir);
      Alcotest.(check string) "the primary file is untouched" legacy (read file))

(* The same mailbox, once the fault is gone: the refusal left it migratable,
   and the backup holds the original bytes. *)
let test_retry_succeeds () =
  with_legacy_mailbox (fun ~dir:_ ~file ~mail ->
      (match
         Mail.fsync_backup__hook_with ~replacement:eio (fun () -> inbox mail)
       with
      | Error (Mail.Storage _) -> ()
      | _ -> Alcotest.fail "the fault was not refused");
      (match inbox mail with
      | Ok [] -> ()
      | Ok _ | Error _ -> Alcotest.fail "the retry failed");
      Alcotest.(check string)
        "the backup is the legacy file" legacy
        (read (file ^ ".v1.bak"));
      Alcotest.(check bool) "the primary file is migrated" true (read file <> legacy))

(* Without a hook the point is [Unix.fsync]: the control of the first test. *)
let test_unhooked_point_is_fsync () =
  with_legacy_mailbox (fun ~dir:_ ~file ~mail ->
      (match inbox mail with
      | Ok [] -> ()
      | Ok _ | Error _ -> Alcotest.fail "the migration failed");
      Alcotest.(check string)
        "the backup is the legacy file" legacy
        (read (file ^ ".v1.bak")))

let () =
  Alcotest.run "fault_backup"
    [
      ( "backup_before_migration",
        [
          Alcotest.test_case "failed fsync refuses" `Quick test_failed_fsync_refuses;
          Alcotest.test_case "retry after the fault" `Quick test_retry_succeeds;
          Alcotest.test_case "unhooked control" `Quick test_unhooked_point_is_fsync;
        ] );
    ]
