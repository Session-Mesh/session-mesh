(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)
module A = Mesh_session_artifacts

let id name n = `Assoc [ ("name", `String name); ("created", `Int n) ]

let reference connector key =
  `Assoc
    [
      ("connector", `String connector);
      ("id", `String key);
      ("kind", `String "note");
      ("title", `String "Example");
      ("url", `String "https://example.invalid/s/fixture");
      ("availability", `String "pending-target");
      ("created_at", `Int 1);
      ("updated_at", `Int 2);
    ]

let count root id =
  A.catalogue root id |> A.get "references" |> A.list |> List.length

let temp f =
  let root = Filename.temp_file "mesh-artifacts-" "" in
  Sys.remove root;
  Unix.mkdir root 0o700;
  Fun.protect
    ~finally:(fun () ->
      Array.iter
        (fun p -> Sys.remove (Filename.concat root p))
        (Sys.readdir root);
      Unix.rmdir root)
    (fun () -> f root)

let held_lock () =
  temp (fun root ->
      let identity = id "held" 1 in
      ignore (A.observe root identity (reference "notes" "original"));
      let ready, notify = Unix.pipe () in
      match Unix.fork () with
      | 0 ->
          Unix.close ready;
          let fd =
            Unix.openfile
              (Filename.concat root "session-artifacts.json.lock")
              [ Unix.O_RDWR ] 0
          in
          Unix.lockf fd Unix.F_LOCK 0;
          ignore (Unix.write_substring notify "1" 0 1);
          Unix.close notify;
          Unix.sleep 10;
          Unix._exit 0
      | child ->
          Unix.close notify;
          Fun.protect
            ~finally:(fun () ->
              Unix.close ready;
              Unix.kill child Sys.sigkill;
              ignore (Unix.waitpid [] child))
            (fun () ->
              let buffer = Bytes.create 1 in
              Alcotest.(check int)
                "child holds the lock" 1
                (Unix.read ready buffer 0 1);
              Alcotest.check_raises
                "read returns while another process has the lock" A.Invalid
                (fun () -> ignore (A.catalogue root identity))))

let missing_after_use () =
  temp (fun root ->
      let scope = id "lost" 1 in
      ignore (A.observe root scope (reference "notes" "original"));
      let catalogue = Filename.concat root "session-artifacts.json" in
      Sys.remove catalogue;
      Alcotest.check_raises "the existing lock prevents a replacement catalogue"
        A.Invalid (fun () -> ignore (A.begin_observation root));
      Alcotest.(check bool)
        "the missing map was not replaced" false
        (Sys.file_exists catalogue))

let lifecycle () =
  temp (fun root ->
      let a = id "a" 1 and b = id "b" 2 in
      ignore (A.observe root a (reference "notes" "one"));
      ignore (A.observe root a (reference "notes" "one"));
      Alcotest.(check int) "dedup/reopen" 1 (count root a);
      Alcotest.(check int) "name reuse" 0 (count root (id "a" 2));
      ignore (A.observe root a (reference "other" "one"));
      Alcotest.(check int) "connector scope" 2 (count root a);
      ignore (A.transfer root a b);
      Alcotest.(check int) "old gone" 0 (count root a);
      Alcotest.(check int) "exact transfer" 2 (count root b);
      ignore (A.revoke root b "notes" "one");
      let rs = A.catalogue root b |> A.get "references" |> A.list in
      let r = List.find (fun r -> A.get "connector" r = `String "notes") rs in
      Alcotest.(check bool)
        "revoked capability removed" true
        (A.get "url" r = `Null);
      ignore (A.remove root b);
      Alcotest.(check int) "removed" 0 (count root b))

let invalid () =
  temp (fun root ->
      let bad =
        `Assoc
          (("url", `String "javascript:alert(1)")
          :: List.remove_assoc "url" (A.fields (reference "notes" "x")))
      in
      Alcotest.check_raises "unsafe link" A.Invalid (fun () ->
          ignore (A.observe root (id "a" 1) bad));
      let duplicate =
        `Assoc
          [ ("name", `String "a"); ("name", `String "b"); ("created", `Int 1) ]
      in
      Alcotest.check_raises "duplicate" A.Invalid (fun () ->
          ignore (A.catalogue root duplicate));
      Unix.chmod root 0o755;
      Alcotest.check_raises "private root" A.Invalid (fun () ->
          ignore (A.catalogue root (id "a" 1)));
      Unix.chmod root 0o700)

let bounded () =
  temp (fun root ->
      for i = 1 to 128 do
        ignore (A.observe root (id "a" 1) (reference "notes" (string_of_int i)))
      done;
      Alcotest.check_raises "capacity" A.Invalid (fun () ->
          ignore (A.observe root (id "a" 1) (reference "notes" "overflow")));
      Alcotest.(check int) "old state preserved" 128 (count root (id "a" 1));
      ignore (A.observe root (id "b" 2) (reference "notes" "existing"));
      Alcotest.check_raises "transfer cannot overwrite" A.Invalid (fun () ->
          ignore (A.transfer root (id "a" 1) (id "b" 2)));
      Alcotest.(check int) "source preserved" 128 (count root (id "a" 1));
      let ch = open_out (Filename.concat root "session-artifacts.json") in
      output_string ch "broken";
      close_out ch;
      Alcotest.(check bool)
        "corruption fails closed" true
        (try
           ignore (count root (id "a" 1));
           false
         with _ -> true))

let connector () =
  let args = `Assoc [ ("path", `String "a.md"); ("label", `String "A") ] in
  Mesh_notes_connector.validate_call "mint_share" args;
  Alcotest.check_raises "caller identity forbidden" A.Invalid (fun () ->
      Mesh_notes_connector.validate_call "mint_share"
        (`Assoc (("session_id", `String "other") :: A.fields args)));
  let p =
    `Assoc
      [
        ("id", `String "share-id");
        ("share_url", `String "https://example.invalid/s/fixture");
        ("scope_kind", `String "note");
        ("scope_path", `String "a.md");
        ("target_present", `Bool false);
      ]
  in
  let result = `Assoc [ ("structuredContent", p) ] in
  let obs =
    Mesh_notes_connector.observation
      (Uri.of_string "https://example.invalid/mcp")
      "mint_share" args result
  in
  Alcotest.(check bool)
    "absent target explicit" true
    (A.get "availability" (A.get "reference" obs) = `String "pending-target");
  Alcotest.check_raises "other origin forbidden" A.Invalid (fun () ->
      ignore
        (Mesh_notes_connector.observation
           (Uri.of_string "https://other.invalid/mcp")
           "mint_share" args result));
  Alcotest.check_raises "unconfirmed revoke" A.Invalid (fun () ->
      ignore
        (Mesh_notes_connector.observation
           (Uri.of_string "https://example.invalid/mcp")
           "revoke_share"
           (`Assoc [ ("id", `String "share-id") ])
           (`Assoc
              [ ("structuredContent", `Assoc [ ("revoked", `Bool false) ]) ])))

let note_links () =
  let module N = Mesh_notes_connector in
  let uri = Uri.of_string "https://example.invalid/prefix/mcp" in
  let path = "folder/a #?%2e%2f-\195\169.md" in
  let create_args path = `Assoc [ ("path", `String path); ("content", `String "text") ] in
  let success = `Assoc [ ("structuredContent", `Assoc [ ("status", `String "ok") ]) ] in
  let create uri path = N.observation uri "create_note" (create_args path) success in
  let observed observation = A.get "reference" observation in
  let note = observed (create uri path) in
  let check_string = Alcotest.(check string) in
  check_string "encoded link"
    "https://example.invalid/prefix/notes/folder/a%20%23%3F%252e%252f-%C3%A9.md"
    (A.string "url" 8192 note);
  check_string "equivalent origin retains the Note identity" (A.string "id" 256 note)
    (create (Uri.of_string "https://example.invalid:443/prefix/mcp/") path
     |> observed |> A.string "id" 256);
  List.iter
    (fun path ->
      check_string "shadowed owner route has no confirmed link" "unrecordable"
        (A.string "action" 32 (create uri path)))
    [ "_new"; "_shares"; "_devices/device/wrapped-key" ];
  check_string "unsupported endpoint has no confirmed link" "unrecordable"
    (A.string "action" 32 (create (Uri.of_string "https://example.invalid/rpc") path));
  check_string "nested utility name is an ordinary Note"
    "https://example.invalid/prefix/notes/folder/_new"
    (create uri "folder/_new" |> observed |> A.string "url" 8192);
  let mint uri path key kind =
    let args =
      `Assoc [ ("path", `String path); ("label", `String "share"); ("kind", `String kind) ]
    in
    let result =
      `Assoc [ ("structuredContent", `Assoc [
        ("id", `String key); ("share_url", `String "https://example.invalid/s/fixture#capability");
        ("scope_path", `String path); ("scope_kind", `String kind); ("target_present", `Bool false)
      ]) ]
    in
    N.observation uri "mint_share" args result
  in
  let share = observed (mint uri path "share-one" "note") in
  let share2 = observed (mint uri path "share-two" "note") in
  let foreign = observed (mint (Uri.of_string "https://example.invalid/another/mcp") path "foreign" "note") in
  let folder = observed (mint uri path "folder" "folder") in
  let collision = observed (mint uri path (A.string "id" 256 note) "note") in
  temp (fun root ->
      let a = id "a" 1 and b = id "b" 2 and after = id "restored" 3 in
      let rows scope = A.catalogue root scope |> A.get "references" |> A.list in
      let note_row scope = List.find A.is_note (rows scope) in
      let shares scope = A.get "shares" (note_row scope) |> A.list in
      let generation () =
        match A.get "generation" (A.begin_observation root) with
        | `Int n -> n
        | _ -> Alcotest.fail "generation"
      in
      let create_only = id "created-only" 4 in
      ignore (A.observe root create_only note);
      Alcotest.(check int) "confirmed creation has one Note row" 1 (count root create_only);
      Alcotest.(check int) "creation does not mint a share" 0 (List.length (shares create_only));
      let create_generation = generation () in
      let mint_generation = generation () in
      ignore (A.observe ~generation:mint_generation root a share);
      Alcotest.(check int) "mint without a Note is standalone" 1 (count root a);
      Alcotest.(check bool) "standalone capability is pending" true
        (A.get "availability" (List.hd (rows a)) = `String "pending-target");
      ignore (A.observe ~generation:create_generation root a note);
      Alcotest.(check int) "late create groups earlier mint" 1 (count root a);
      Alcotest.(check int) "one associated share" 1 (List.length (shares a));
      ignore (A.observe root a share2);
      ignore (A.observe root a foreign);
      ignore (A.observe root a folder);
      ignore (A.observe root a collision);
      ignore (A.observe root a note);
      Alcotest.(check int) "only exact-origin Note shares are grouped" 3 (count root a);
      Alcotest.(check int) "multiple shares and colliding ID preserved" 3 (List.length (shares a));
      ignore (A.observe root b share);
      Alcotest.(check int) "other session's share standalone" 1 (count root b);
      let delayed = generation () in
      ignore (A.revoke root b "notes" "share-one");
      ignore (A.revoke root b "notes" (A.string "id" 256 note));
      ignore (A.observe ~generation:delayed root a share);
      check_string "Note link survives revocation" (A.string "url" 8192 note)
        (A.string "url" 8192 (note_row a));
      Alcotest.(check int) "only the unaffected share retains its capability" 1
        (List.length (List.filter (fun r -> A.get "url" r <> `Null) (shares a)));
      Alcotest.(check bool) "other session's revoked capability cleared" true
        (A.get "url" (List.hd (rows b)) = `Null);
      ignore (A.transfer root a after);
      Alcotest.(check int) "association survives restore" 3 (List.length (shares after));
      Alcotest.(check int) "source removed on restore" 0 (count root a);
      let unrecordable =
        Mesh_artifacts_worker.record root
          (`Assoc [
            ("op", `String "notes-record");
            ("session", after);
            ("generation", `Int (generation ()));
            ("attributed", `Bool true);
            ("outcome", `Assoc [ ("status", `String "success"); ("observation", create uri "_new") ])
          ])
      in
      check_string "confirmed upstream success" "success" (A.string "status" 32 unrecordable);
      check_string "unrepresentable Note not recorded" "not-recorded"
        (A.string "catalogue" 32 unrecordable))

let concurrent () =
  temp (fun root ->
      flush_all ();
      let children =
        List.init 8 (fun i ->
            match Unix.fork () with
            | 0 -> (
                try
                  ignore
                    (A.observe root (id "a" 1)
                       (reference "notes" (string_of_int i)));
                  Unix._exit 0
                with error ->
                  Printf.eprintf "artifact writer %d: %s\n%!" i (Printexc.to_string error);
                  Unix._exit 1)
            | pid -> pid)
      in
      (* Reap every child before any assertion can trigger directory cleanup. *)
      let rec wait pid =
        try snd (Unix.waitpid [] pid)
        with Unix.Unix_error (Unix.EINTR, _, _) -> wait pid
      in
      let statuses = List.map wait children in
      List.iteri
        (fun i status ->
          Alcotest.(check bool)
            (Printf.sprintf "writer %d completed" i) true
            (status = Unix.WEXITED 0))
        statuses;
      Alcotest.(check int)
        "no cross-process lost updates" 8
        (count root (id "a" 1));
      let st = Unix.stat (Filename.concat root "session-artifacts.json") in
      Alcotest.(check int)
        "private persisted capability file" 0
        (st.Unix.st_perm land 0o077))

let published_stage_name_reused () =
  temp (fun root ->
      let destination = Filename.concat root "published" in
      let reused =
        let source = ref "" in
        A.with_staged_file root ".stage-" (fun ch publish ->
            close_out ch;
            publish
              (fun tmp path ->
                Unix.rename tmp path;
                source := tmp;
                let fd = Unix.openfile tmp [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL ] 0o600 in
                Unix.close fd)
              destination);
        !source
      in
      Alcotest.(check bool) "published file exists" true (Sys.file_exists destination);
      Alcotest.(check bool) "reused temporary name survives cleanup" true (Sys.file_exists reused))

let ordering () =
  temp (fun root ->
      let begin_ () =
        match A.get "generation" (A.begin_observation root) with
        | `Int n -> n
        | _ -> assert false
      in
      let delayed = begin_ () in
      ignore (A.revoke root (id "b" 2) "notes" "shared");
      ignore
        (A.observe ~generation:delayed root (id "a" 1)
           (reference "notes" "shared"));
      let row () =
        A.catalogue root (id "a" 1) |> A.get "references" |> A.list |> List.hd
      in
      Alcotest.(check bool)
        "revoke before first observation" true
        (A.get "url" (row ()) = `Null);
      let fresh = begin_ () in
      ignore
        (A.observe ~generation:fresh root (id "a" 1)
           (reference "notes" "shared"));
      Alcotest.(check bool)
        "fresh later confirmation allowed" true
        (A.get "url" (row ()) <> `Null);
      ignore
        (A.observe ~generation:delayed root (id "a" 1)
           (reference "notes" "shared"));
      Alcotest.(check bool)
        "old result cannot overwrite fresh" true
        (A.get "generation" (row ()) = `Int fresh);
      ignore (A.revoke root (id "b" 2) "notes" "shared");
      Alcotest.(check bool)
        "other session revoke" true
        (A.get "url" (row ()) = `Null))

let failed_initialization () =
  temp (fun root ->
      let scope = id "first" 1 in
      let disk_full = Unix.Unix_error (Unix.ENOSPC, "write", "catalogue") in
      Alcotest.check_raises "first admission fails before publication" disk_full
        (fun () -> ignore (A.with_store root (fun _ -> raise disk_full)));
      let lock = Filename.concat root "session-artifacts.json.lock" in
      Alcotest.(check int) "retry evidence needs no bytes written to the lock"
        0 (Unix.stat lock).Unix.st_size;
      Alcotest.(check bool) "failed initialization proves an empty catalogue"
        true (A.catalogue_uninitialized root);
      ignore (A.observe root scope (reference "notes" "first"));
      Alcotest.(check int) "retry publishes the catalogue" 1 (count root scope);
      Sys.remove (Filename.concat root "session-artifacts.json");
      Alcotest.(check bool) "a missing published catalogue stays unknown"
        false (A.catalogue_uninitialized root);
      Alcotest.check_raises "a published catalogue cannot be recreated" A.Invalid
        (fun () -> ignore (A.begin_observation root)))

let invalid_existing_without_lock () =
  temp (fun root ->
      let catalogue = Filename.concat root "session-artifacts.json" in
      let ch = open_out_gen [ Open_wronly; Open_creat; Open_excl ] 0o600 catalogue in
      output_string ch "{}";
      close_out ch;
      Alcotest.check_raises "refuse corrupted catalogue" A.Invalid
        (fun () -> ignore (A.catalogue root (id "old" 1)));
      Unix.rename catalogue (catalogue ^ ".damaged");
      Alcotest.(check bool) "a moved catalogue still witnesses prior use"
        false (A.catalogue_uninitialized root);
      Alcotest.check_raises "refuse to overwrite missing catalogue history" A.Invalid
        (fun () -> ignore (A.begin_observation root)))

let initialization_with_owner_execute_mask () =
  temp (fun root ->
      let previous_mask = Unix.umask 0o100 in
      Fun.protect ~finally:(fun () -> ignore (Unix.umask previous_mask)) (fun () ->
          let disk_full = Unix.Unix_error (Unix.ENOSPC, "write", "catalogue") in
          Alcotest.check_raises "admission reached the first write" disk_full
            (fun () -> ignore (A.with_store root (fun _ -> raise disk_full)));
          Alcotest.(check bool) "retry state survives the owner-execute mask"
            true (A.catalogue_uninitialized root);
          let scope = id "masked" 1 in
          ignore (A.observe root scope (reference "notes" "first"));
          Alcotest.(check int) "retry published the reference" 1 (count root scope);
          Sys.remove (Filename.concat root "session-artifacts.json");
          Alcotest.(check bool) "published history remains sealed"
            false (A.catalogue_uninitialized root)))

let full_fences () =
  temp (fun root ->
      let scope = id "source" 1 in
      ignore (A.observe root scope (reference "notes" "target"));
      ignore (A.observe root scope (reference "notes" "untouched"));
      let delayed =
        match A.get "generation" (A.begin_observation root) with
        | `Int n -> n
        | _ -> assert false
      in
      ignore (A.with_store root (fun (entries, _, generation, floor) ->
          let fences = List.init 4096 (fun n ->
              `Assoc [ ("connector", `String "notes");
                       ("id", `String (Printf.sprintf "previous-%d" n));
                       ("barrier", `Int generation) ]) in
          (`Null, Some (entries, fences, generation, floor))));
      ignore (A.revoke root scope "notes" "target");
      let get_ref name =
        A.catalogue root scope |> A.get "references" |> A.list
        |> List.find (fun r -> A.get "id" r = `String name)
      in
      Alcotest.(check bool) "revoked link removed" true (A.get "url" (get_ref "target") = `Null);
      Alcotest.(check bool) "unrelated link preserved" true (A.get "url" (get_ref "untouched") <> `Null);
      Alcotest.check_raises "compaction refuses an in-flight observation" A.Invalid
        (fun () -> ignore (A.observe ~generation:delayed root scope (reference "notes" "previous-0")));
      ignore (A.observe root scope (reference "notes" "previous-0"));
      Alcotest.(check bool) "fresh confirmation after compaction" true (A.get "url" (get_ref "previous-0") <> `Null))

let outcomes () =
  List.iter
    (fun reason ->
      let p =
        `Assoc
          [
            ("status", `String "error");
            ("reason", `String reason);
            ("message", `String "fixture");
          ]
      in
      List.iter
        (fun result ->
          Alcotest.(check bool)
            reason true
            (Mesh_notes_connector.write_outcome "create_note" result
            = `String "upstream-error"))
        [
          `Assoc [ ("structuredContent", p) ];
          `Assoc
            [
              ( "content",
                `List
                  [
                    `Assoc
                      [
                        ("type", `String "text");
                        ("text", `String (Yojson.Safe.to_string p));
                      ];
                  ] );
            ];
        ])
    [
      "outside_root";
      "already_exists";
      "missing_target";
      "missing_parent";
      "too_large";
      "not_text";
      "not_a_file";
      "io_error";
      "unreachable";
      "unauthorized";
      "missing_share";
      "not_configured";
      "endpoint_failure";
      "invalid_argument";
    ]

let legacy_revocation () =
  temp (fun root ->
      let active = reference "notes" "legacy" in
      let revoked = A.tombstone active in
      let old =
        `Assoc
          [
            ("version", `Int 1);
            ( "sessions",
              `List
                [
                  A.entry (id "a" 1) [ active ]; A.entry (id "b" 2) [ revoked ];
                ] );
          ]
      in
      let path = Filename.concat root "session-artifacts.json" in
      let ch =
        open_out_gen [ Open_wronly; Open_creat; Open_trunc ] 0o600 path
      in
      output_string ch (Yojson.Safe.to_string old);
      close_out ch;
      let row =
        A.catalogue root (id "a" 1) |> A.get "references" |> A.list |> List.hd
      in
      Alcotest.(check bool)
        "v1 cross-session revoke remains authoritative" true
        (A.get "url" row = `Null))

let transfer_proof () =
  temp (fun root ->
      let a = id "a" 1 and b = id "b" 2 in
      Alcotest.check_raises "absence is not empty proof" A.Invalid (fun () ->
          ignore (A.transfer root a b));
      Alcotest.(check bool)
        "transfer does not initialize missing catalogue" false
        (Sys.file_exists (Filename.concat root "session-artifacts.json"));
      ignore (A.begin_observation root);
      let absent = A.transfer root a b in
      Alcotest.(check bool)
        "new empty store does not prove old scope empty" true
        (A.get "transfer_status" absent = `String "source-absent");
      ignore
        (A.with_store root (fun (entries, barriers, generation, floor) ->
             (`Null, Some (A.entry a [] :: entries, barriers, generation, floor))));
      let empty = A.transfer root a b in
      Alcotest.(check bool)
        "valid existing empty scope" true
        (A.get "transfer_status" empty = `String "source-empty"
        && A.get "catalogue_present" empty = `Bool true
        && A.get "transferred" empty = `Bool false);
      ignore (A.observe root a (reference "notes" "proof"));
      let moved = A.transfer root a b in
      Alcotest.(check bool)
        "published move" true
        (A.get "transfer_status" moved = `String "moved"
        && A.get "transferred" moved = `Bool true);
      let retry = A.transfer root a b in
      Alcotest.(check bool)
        "retry obtains exact target provenance" true
        (A.get "transfer_status" retry = `String "already-moved"
        && A.get "catalogue_present" retry = `Bool true);
      Alcotest.(check int) "committed target retains reference" 1 (count root b);
      ignore (A.observe root b (reference "notes" "later"));
      ignore (A.revoke root b "notes" "proof");
      Alcotest.(check bool)
        "proof survives normalization/observe/revoke" true
        (A.get "transfer_status" (A.transfer root a b) = `String "already-moved"))

let knowledge_proof () =
  temp (fun root ->
      let a = id "a" 1 in
      Alcotest.check_raises "missing file cannot emit zero proof" A.Invalid
        (fun () -> ignore (A.catalogue root a));
      ignore (A.begin_observation root);
      let absent = A.catalogue root a in
      Alcotest.(check bool)
        "existing empty store has no source proof" true
        (A.get "catalogue_present" absent = `Bool true
        && A.get "source_present" absent = `Bool false);
      ignore
        (A.with_store root (fun (entries, barriers, generation, floor) ->
             (`Null, Some (A.entry a [] :: entries, barriers, generation, floor))));
      let zero = A.catalogue root a in
      Alcotest.(check bool)
        "explicit zero scope is affirmative" true
        (A.get "catalogue_present" zero = `Bool true
        && A.get "source_present" zero = `Bool true
        && A.get "references" zero = `List []);
      Sys.rename
        (Filename.concat root "session-artifacts.json")
        (Filename.concat root "backup.json");
      Alcotest.check_raises "disappearance cannot synthesize zero proof"
        A.Invalid (fun () -> ignore (A.catalogue root a)))

let native_routing () =
  temp (fun root ->
      let module W = Mesh_artifacts_worker in
      let before = id "source" 1 and after = id "restored" 2 in
      let store = Filename.concat root "session-artifacts.json" in
      let check label expected value =
        Alcotest.(check bool) label expected value
      in
      check "absence stays unknown" true
        (A.get "required" (A.restore_probe root before) = `Bool true);
      let prepare tool =
        W.prepare root
          (`Assoc
             [
               ("op", `String "notes-prepare");
               ("session", before);
               ("nonce", `String "fixture");
               ("tool", `String tool);
             ])
      in
      check "missing grant denies" true
        (A.get "allowed" (prepare "mint_share") = `Bool false);
      check "denial creates no catalogue" false (Sys.file_exists store);
      let path = Filename.concat root "notes-grants.json" in
      let fd =
        Unix.openfile path [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL ] 0o600
      in
      let channel = Unix.out_channel_of_descr fd in
      output_string channel
        "{\"version\":1,\"sessions\":[{\"name\":\"source\",\"created\":1,\"nonce\":\"fixture\",\"tools\":[\"create_note\",\"mint_share\",\"revoke_share\"]}]}";
      close_out channel;
      let create = prepare "create_note" in
      check "create granted with generation" true
        (A.get "allowed" create = `Bool true && A.get "generation" create = `Int 1);
      check "create admission initializes catalogue" true
        (Sys.file_exists store);
      let admission = prepare "mint_share" in
      let generation = A.get "generation" admission in
      check "share admits durable generation" true (generation = `Int 2);
      let record attributed observation =
        W.record root
          (`Assoc
             [
               ("op", `String "notes-record");
               ("session", before);
               ("generation", generation);
               ("attributed", `Bool attributed);
               ( "outcome",
                 `Assoc
                   [
                     ("status", `String "success"); ("observation", observation);
                   ] );
             ])
      in
      let observation =
        `Assoc
          [
            ("action", `String "observe");
            ("reference", reference "notes" "fixture");
          ]
      in
      check "ended source cannot record mint" true
        (A.get "catalogue" (record false observation) = `String "not-recorded");
      let success = record true observation in
      check "live source records mint" true
        (A.get "catalogue" success = `String "recorded");
      check "internal observation removed" false
        (List.mem_assoc "observation" (A.fields success));
      let revoked =
        record false
          (`Assoc [ ("action", `String "revoke"); ("id", `String "fixture") ])
      in
      check "ended source still clears confirmed revoke" true
        (A.get "catalogue" revoked = `String "recorded");
      ignore (record true observation);
      let saved =
        List.hd (A.list (A.get "references" (A.catalogue root before)))
      in
      check "delayed mint remains revoked" true (A.get "url" saved = `Null);
      check "unknown action refuses mutation" true
        (A.get "catalogue"
           (record true (`Assoc [ ("action", `String "remove") ]))
        = `String "not-recorded");
      ignore
        (A.with_store root (fun (entries, barriers, counter, floor) ->
             ( `Null,
               Some (A.entry (id "empty" 3) [] :: entries, barriers, counter, floor) )));
      check "affirmative source zero" true
        (A.get "required" (A.restore_probe root (id "empty" 3)) = `Bool false);
      check "native zero transfer completion" true
        (A.get "complete" (A.restore_transfer root (id "empty" 3) after)
        = `Bool true);
      check "native absent source cannot complete" true
        (A.get "complete" (A.restore_transfer root (id "absent" 4) after)
        = `Bool false);
      Unix.chmod store 0o644;
      check "admission storage failure remains unavailable, not denied" true
        (A.get "status" (prepare "mint_share") = `String "unavailable");
      check "unsafe catalogue stays unknown" true
        (A.get "required" (A.restore_probe root before) = `Bool true);
      check "store failure after upstream success is partial" true
        (A.get "catalogue" (record true observation) = `String "not-recorded"))

let () =
  Alcotest.run "session artifacts"
    [
      ( "catalogue",
        [
          Alcotest.test_case "lifecycle" `Quick lifecycle;
          Alcotest.test_case "validation" `Quick invalid;
          Alcotest.test_case "bounds/corruption" `Quick bounded;
          Alcotest.test_case "concurrent writers" `Quick concurrent;
          Alcotest.test_case "published staging name reused" `Quick published_stage_name_reused;
          Alcotest.test_case "bounded lock contention" `Quick held_lock;
          Alcotest.test_case "missing catalogue after use" `Quick
            missing_after_use;
          Alcotest.test_case "recover failed initialization" `Quick failed_initialization;
          Alcotest.test_case "preserve corrupt catalogue history" `Quick invalid_existing_without_lock;
          Alcotest.test_case "initialize under owner-execute umask" `Quick initialization_with_owner_execute_mask;
          Alcotest.test_case "ordered global revocation" `Quick ordering;
          Alcotest.test_case "revocation fence capacity" `Quick full_fences;
          Alcotest.test_case "legacy global revocation" `Quick legacy_revocation;
          Alcotest.test_case "transfer completion proof" `Quick transfer_proof;
          Alcotest.test_case "restore knowledge proof" `Quick knowledge_proof;
          Alcotest.test_case "native admission recording and restore policy"
            `Quick native_routing;
        ] );
      ( "connector",
        [
          Alcotest.test_case "validation" `Quick connector;
          Alcotest.test_case "Note links and independent shares" `Quick note_links;
          Alcotest.test_case "Outcome variants" `Quick outcomes;
        ] );
    ]
