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
  | Error (Db.Refused msg | Db.Unusable msg | Db.Held msg) -> Alcotest.fail msg

let private_sidecars () =
  with_file @@ fun path ->
  let old_mask = Unix.umask 0o022 in
  Fun.protect ~finally:(fun () -> ignore (Unix.umask old_mask)) @@ fun () ->
  with_store path @@ fun _ ->
  List.iter
    (fun suffix ->
      Alcotest.(check int) ("private database file " ^ suffix) 0o600 (Unix.stat (path ^ suffix)).st_perm)
    [ ""; "-wal"; "-shm" ]

let create_switch ?switch_binding store =
  let source = Yojson.Safe.from_string {|{"id":"s","created":1.0,"agent":"codex","cwd":"/work"}|} in
  let body = Yojson.Safe.from_string {|{"action":"switch_account","account":"target"}|} in
  match Db.create store ~source body ~enabled_agent:(( = ) "codex") ~resumable:(( = ) "codex")
          ~current_account:"source" ?switch_binding () with
  | Ok request -> request
  | Error msg -> Alcotest.fail msg

let request_id request = Yojson.Safe.Util.(request |> member "id" |> to_string)

let legacy_writer () =
  with_file @@ fun path ->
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
    let id = request_id (create_switch ~switch_binding store) in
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
      (Result.to_option (Db.decide store id ~approve:true ~claim_nonce:claim.claim_nonce ~approved_options:None ~options_revision:`Null));
    let count = ref "" in
    Sql.Rc.check (Sql.exec_not_null_no_headers old ~cb:(fun row -> count := row.(0))
                    "SELECT count(*) FROM session_requests WHERE state = 'approved'");
    Alcotest.(check string) "old reader sees no approved request" "0" !count;
    refused "executing";
    check_state "native execution" "executing" (Db.begin_execution store id);
    id
  in
  with_store path (fun store -> check_state "recovery after restart" "execution_unknown" (Db.status store id))

let legacy_schema () =
  with_file @@ fun path ->
  let original = with_store path (fun store -> create_switch store) in
  let make_old () =
    let old = Sql.db_open path in
    Fun.protect ~finally:(fun () -> ignore (Sql.db_close old)) @@ fun () ->
    List.iter (fun statement -> Sql.Rc.check (Sql.exec old statement))
      [
        "DROP TRIGGER native_switch_legacy_insert";
        "DROP TRIGGER native_switch_legacy_update";
        "ALTER TABLE session_requests DROP COLUMN switch_binding_json";
      ]
  in
  make_old ();
  with_store path @@ fun store ->
  match Db.status store (request_id original) with
  | Some (`Assoc fields as migrated) ->
      Alcotest.(check string) "old request preserved" (Yojson.Safe.to_string original) (Yojson.Safe.to_string migrated);
      Alcotest.(check bool) "no binding invented" false (List.mem_assoc "switch_binding" fields)
  | Some _ | None -> Alcotest.fail "migrated request missing"

let configured_requests () =
  with_file @@ fun path ->
  let source = Yojson.Safe.from_string {|{"id":"s","created":1.0,"agent":"codex","cwd":"/work"}|} in
  let opts = [ ("cwd", `String "/some project"); ("account", `String "travel"); ("effort", `String "high");
               ("initial_prompt", `String "first\nsecond") ] in
  let create store body ?conversation () =
    Db.create store ~source (`Assoc body) ~enabled_agent:(( = ) "codex") ~resumable:(( = ) "codex") ?conversation ()
  in
  let ok = function Ok v -> v | Error m -> Alcotest.fail m in
  let some = function Some v -> v | None -> Alcotest.fail "expected request" in
  let first =
    with_store path @@ fun store ->
    let fields = [ ("action", `String "create"); ("preset", `String "codex") ] in
    let req =
      create store (fields @ opts @ [ ("identifier", `String "work-id"); ("name", `String "work-id");
                                         ("title", `String "  Équipe\t réseau  ") ]) () |> ok
    in
    Alcotest.(check bool) "conflicting identifier refused" true
      (create store (fields @ [ ("identifier", `String "one"); ("name", `String "two") ]) ()
       = Error "Session identifier conflicts with name");
    let refusal = create store (fields @ [ ("cwd", `String "relative") ]) () in
    let prefix = String.make 59 'a' in
    let clipped = create store (fields @ [ ("title", `String (prefix ^ " b")) ]) () |> ok in
    Alcotest.(check string) "truncated title has no trailing space" prefix
      Yojson.Safe.Util.(clipped |> member "title" |> to_string);
    Alcotest.(check bool) "relative cwd refused" true
      (refusal = Error "Working directory must be an absolute path");
    let refusal = create store [ ("action", `String "restart"); ("command", `String "pwd") ] () in
    Alcotest.(check bool) "restart cannot carry a command" true (refusal = Error "Invalid request fields");
    request_id req
  in
  with_store path @@ fun store ->
  let member = Yojson.Safe.Util.member in
  let claim id =
    Db.claim store id ~tab_nonce:(String.make 32 'a') ~claim_nonce:None |> ok |> some
  in
  let first_claim = claim first in
  Alcotest.(check bool) "title normalised" true (member "title" first_claim.request = `String "Équipe réseau");
  Alcotest.(check bool) "identifier retained in legacy field" true (member "name" first_claim.request = `String "work-id");
  List.iter
    (fun (key, v) ->
      Alcotest.(check string) key (Yojson.Safe.to_string v)
        (member key first_claim.request |> Yojson.Safe.to_string))
    opts;
  let downgrade = Sql.db_open path in
  Fun.protect ~finally:(fun () -> ignore (Sql.db_close downgrade)) @@ fun () ->
  Alcotest.(check string) "legacy approval refused" "CONSTRAINT"
    (Sql.exec downgrade "UPDATE session_requests SET state = 'configured_approved' WHERE action = 'create'"
     |> Sql.Rc.to_string);
  ignore
    (Db.decide store first ~approve:true ~claim_nonce:first_claim.claim_nonce ~approved_options:(Some [])
       ~options_revision:(`String "revision")
    |> Result.get_ok);
  let execution = Db.begin_execution store first |> some in
  Alcotest.(check string) "prompt retained for execution" "\"first\\nsecond\""
    (member "initial_prompt" execution |> Yojson.Safe.to_string);
  Alcotest.(check bool) "same id cannot execute again" true (Db.begin_execution store first = None)

let recover_titled_launch () =
  with_file @@ fun path ->
  let source = Yojson.Safe.from_string {|{"id":"s","created":1.0,"agent":"codex","cwd":"/work"}|} in
  let outcome = `Assoc [ ("id", `String "launched"); ("title_error", `String "unconfirmed") ] in
  let id =
    with_store path @@ fun store ->
    let request = Db.create store ~source
        (`Assoc [ ("action", `String "create"); ("preset", `String "codex"); ("title", `String "Work") ])
        ~enabled_agent:(( = ) "codex") ~resumable:(( = ) "codex") () |> Result.get_ok in
    let id = request_id request in
    let claim = Db.claim store id ~tab_nonce:(String.make 32 'a') ~claim_nonce:None |> Result.get_ok |> Option.get in
    ignore (Db.decide store id ~approve:true ~claim_nonce:claim.claim_nonce ~approved_options:(Some [])
              ~options_revision:(`String "revision") |> Result.get_ok);
    ignore (Db.begin_execution store id |> Option.get);
    Alcotest.(check bool) "launch recorded" true (Db.record_launch_receipt store id outcome);
    id
  in
  with_store path @@ fun store ->
  let recovered = Db.status store id |> Option.get in
  Alcotest.(check string) "completed after interruption" "completed"
    Yojson.Safe.Util.(recovered |> member "state" |> to_string);
  Alcotest.(check string) "launch result preserved" (Yojson.Safe.to_string outcome)
    (Yojson.Safe.Util.member "result" recovered |> Yojson.Safe.to_string);
  Alcotest.(check bool) "no second launch" true (Db.begin_execution store id = None)

let placed_requests () =
  with_file @@ fun path ->
  let source = Yojson.Safe.from_string {|{"id":"s","created":1.0,"agent":"codex","cwd":"/work"}|} in
  let create store body =
    Db.create store ~source (`Assoc body) ~enabled_agent:(( = ) "codex") ~resumable:(( = ) "codex") ()
  in
  let fields = [ ("action", `String "create"); ("preset", `String "codex") ] in
  let member = Yojson.Safe.Util.member in
  let outcome = `Assoc [ ("folder_error", `String "unplaced"); ("id", `String "launched") ] in
  let id =
    with_store path @@ fun store ->
    List.iter
      (fun (label, folder) ->
        Alcotest.(check bool) label true
          (create store (fields @ [ ("folder", folder) ]) = Error "Invalid session list folder"))
      [ ("empty folder refused", `String ""); ("untrimmed folder refused", `String " Planning");
        ("non-string folder refused", `Int 1) ];
    Alcotest.(check bool) "restart cannot name a folder" true
      (create store [ ("action", `String "restart"); ("folder", `String "Planning") ] = Error "Invalid request fields");
    let plain = create store fields |> Result.get_ok in
    Alcotest.(check bool) "omitted folder adds no field" true (member "folder" plain = `Null);
    let request = create store (fields @ [ ("folder", `String "Planning") ]) |> Result.get_ok in
    Alcotest.(check bool) "folder shown on the request" true (member "folder" request = `String "Planning");
    let id = request_id request in
    let claim = Db.claim store id ~tab_nonce:(String.make 32 'a') ~claim_nonce:None |> Result.get_ok |> Option.get in
    (* an older server would approve into a state whose execution ignores the folder *)
    let downgrade = Sql.db_open path in
    List.iter
      (fun state ->
        Alcotest.(check string) ("legacy " ^ state ^ " refused") "CONSTRAINT"
          (Sql.exec downgrade
             ("UPDATE session_requests SET state = '" ^ state ^ "' WHERE action = 'create' AND folder IS NOT NULL")
          |> Sql.Rc.to_string))
      [ "approved_options_v1"; "configured_approved"; "titled_approved"; "executing" ];
    ignore (Sql.db_close downgrade);
    ignore (Db.decide store id ~approve:true ~claim_nonce:claim.claim_nonce ~approved_options:(Some [])
              ~options_revision:(`String "revision") |> Result.get_ok);
    let execution = Db.begin_execution store id |> Option.get in
    Alcotest.(check bool) "folder retained for execution" true (member "folder" execution = `String "Planning");
    Alcotest.(check bool) "launch recorded" true (Db.record_launch_receipt store id outcome);
    id
  in
  with_store path @@ fun store ->
  let recovered = Db.status store id |> Option.get in
  Alcotest.(check string) "completed after interruption" "completed"
    Yojson.Safe.Util.(recovered |> member "state" |> to_string);
  Alcotest.(check string) "launch result preserved" (Yojson.Safe.to_string outcome)
    (member "result" recovered |> Yojson.Safe.to_string);
  Alcotest.(check bool) "no second launch" true (Db.begin_execution store id = None)

let yolo_delegation () =
  with_file @@ fun path ->
  let source created = `Assoc [ ("id", `String "s"); ("created", `Float created); ("agent", `String "codex") ] in
  let create store source body =
    Db.create store ~source body ~enabled_agent:(( = ) "codex-yolo") ~resumable:(( = ) "codex")
      ~yolo_options:("revision", []) () |> Result.get_ok
  in
  let yolo = `Assoc [ ("action", `String "create"); ("preset", `String "codex-yolo") ] in
  let grant = `Assoc [ ("action", `String "allow_yolo") ] in
  let state row = Yojson.Safe.Util.(row |> member "state" |> to_string) in
  let decide store req approve =
    let id = request_id req in
    let claim = Db.claim store id ~tab_nonce:(String.make 32 'a') ~claim_nonce:None |> Result.get_ok |> Option.get in
    Db.decide store id ~approve ~claim_nonce:claim.claim_nonce ~approved_options:None
      ~options_revision:`Null |> Result.get_ok
  in
  with_store path (fun store ->
      let disabled = create store (source 1.) yolo in
      Alcotest.(check string) "ungranted launch" "pending" (state disabled);
      let legacy = Sql.db_open path in
      Fun.protect ~finally:(fun () -> ignore (Sql.db_close legacy)) (fun () ->
          Alcotest.(check string) "old writer cannot approve a YOLO launch" "CONSTRAINT"
            (Sql.exec legacy "UPDATE session_requests SET state = 'approved_options_v1' WHERE preset = 'codex-yolo'"
             |> Sql.Rc.to_string));
      Alcotest.(check string) "refused delegation" "rejected" (state (decide store (create store (source 1.) grant) false));
      Alcotest.(check string) "still pending" "pending" (state (create store (source 1.) yolo));
      Alcotest.(check string) "grant completed" "completed" (state (decide store (create store (source 1.) grant) true)));
  with_store path @@ fun store ->
  Alcotest.(check string) "same incarnation delegated after reopening" "approved" (state (create store (source 1.) yolo));
  Alcotest.(check string) "replacement must request consent" "pending" (state (create store (source 2.) yolo))

let () =
  Alcotest.run "session request storage"
    [
      ( "sqlite",
        [
          Alcotest.test_case "private WAL files under umask 022" `Quick private_sidecars;
          Alcotest.test_case "old writer cannot approve or execute a bound switch" `Quick legacy_writer;
          Alcotest.test_case "old schema migrates without a binding" `Quick legacy_schema;
          Alcotest.test_case "configured requests survive reopening and execute at most once" `Quick configured_requests;
          Alcotest.test_case "interrupted title operation preserves the launch receipt" `Quick recover_titled_launch;
          Alcotest.test_case "create requests name a session-list folder" `Quick placed_requests;
          Alcotest.test_case "YOLO delegation is durable and incarnation scoped" `Quick yolo_delegation;
        ] );
    ]
