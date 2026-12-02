(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Db = Session_request_db
module Sql = Sqlite3

let with_file f =
  let dir = Filename.temp_dir ~perms:0o700 "request-storage-" "" in
  let cleanup () =
    Array.iter (fun file -> Unix.unlink (Filename.concat dir file)) (Sys.readdir dir);
    Unix.rmdir dir
  in
  Fun.protect ~finally:cleanup (fun () -> f (Filename.concat dir "session-requests.sqlite3"))

let with_store path f =
  match Db.open_store ~clock:(fun () -> 10.) ~retain_terminal:(fun _ -> false) path with
  | Ok store -> Fun.protect ~finally:(fun () -> Db.close store) (fun () -> f store)
  | Error (Db.Refused msg | Db.Unusable msg) -> Alcotest.fail msg

let private_sidecars () =
  with_file @@ fun path ->
  let old_mask = Unix.umask 0o022 in
  Fun.protect ~finally:(fun () -> ignore (Unix.umask old_mask)) @@ fun () ->
  with_store path @@ fun _ ->
  List.iter
    (fun suffix ->
      Alcotest.(check int) ("private database file " ^ suffix) 0o600 (Unix.stat (path ^ suffix)).st_perm)
    [ ""; "-wal"; "-shm" ]

let legacy_writer () =
  with_file @@ fun path ->
  let source = Yojson.Safe.from_string {|{"id":"s","created":1.0,"agent":"codex","cwd":"/work"}|} in
  let body = Yojson.Safe.from_string {|{"action":"switch_account","account":"target"}|} in
  let account id digit =
    `Assoc [ ("id", `String id); ("context_revision", `String (String.make 64 digit)) ]
  in
  let switch_binding =
    `Assoc
      [
        ("backend", `String "codex"); ("conversation", `String "12345678-abcd");
        ("agent_pid", `Int 123); ("agent_start", `String "1234");
        ("source", account "source" 'a'); ("target", account "target" 'b');
      ]
  in
  let check_state label expected = function
    | Some row ->
        let open Yojson.Safe.Util in
        Alcotest.(check string) label expected (row |> member "state" |> to_string)
    | None -> Alcotest.failf "%s: missing request" label
  in
  let id =
    with_store path @@ fun store ->
    let request =
      match Db.create store ~source body ~enabled_agent:(( = ) "codex") ~resumable:(( = ) "codex")
              ~current_account:"source" ~switch_binding () with
      | Ok request -> request
      | Error msg -> Alcotest.fail msg
    in
    let id = Yojson.Safe.Util.(request |> member "id" |> to_string) in
    let claim =
      match Db.claim store id ~tab_nonce:(String.make 32 'a') ~claim_nonce:None with
      | Ok (Some claim) -> claim
      | Ok None -> Alcotest.fail "no claim for the new request"
      | Error msg -> Alcotest.fail msg
    in
    let old = Sql.db_open path in
    Fun.protect ~finally:(fun () -> ignore (Sql.db_close old)) @@ fun () ->
    let refused state =
      let stmt = Sql.prepare old "UPDATE session_requests SET state = ? WHERE id = ?" in
      Fun.protect ~finally:(fun () -> ignore (Sql.finalize stmt)) @@ fun () ->
      Sql.Rc.check (Sql.bind_text stmt 1 state);
      Sql.Rc.check (Sql.bind_text stmt 2 id);
      Alcotest.(check string) ("old writer refused " ^ state) "CONSTRAINT" (Sql.Rc.to_string (Sql.step stmt));
      Alcotest.(check string) "old writer error" "native switch requires a compatible server" (Sql.errmsg old)
    in
    refused "approved";
    check_state "request remains claimed" "claimed" (Db.status store id);
    check_state "native approval" "approved"
      (Db.decide store id ~approve:true ~claim_nonce:claim.claim_nonce ~approved_options:None ~options_revision:`Null);
    let count = ref "" in
    Sql.Rc.check (Sql.exec_not_null_no_headers old ~cb:(fun row -> count := row.(0))
                    "SELECT count(*) FROM session_requests WHERE state = 'approved'");
    Alcotest.(check string) "old reader sees no approved request" "0" !count;
    refused "executing";
    check_state "native execution" "executing" (Db.begin_execution store id);
    id
  in
  with_store path (fun store -> check_state "recovery after restart" "execution_unknown" (Db.status store id))

let () =
  Alcotest.run "session request storage"
    [
      ( "sqlite",
        [
          Alcotest.test_case "private WAL files under umask 022" `Quick private_sidecars;
          Alcotest.test_case "old writer cannot approve or execute a bound switch" `Quick legacy_writer;
        ] );
    ]
