(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Account = Client_account.Make (struct let name = "codex" end)

let field name json = Yojson.Safe.Util.member name json
let ok = function Ok value -> value | Error error -> Alcotest.fail (G7b_error.message error)

let world () =
  let reads = ref 0 and profiles = ref 0 and changing = ref false and stat_reads = ref 0 in
  let module Proc = struct
    let euid () = 700
    let stat _ = Ok { Account_context.uid = 700; dev = 1; ino = 2; is_dir = true }
    let list_dir _ = Ok []
    let read path ~max:_ =
      incr reads;
      if String.ends_with ~suffix:"/environ" path then
        Ok "HOME=/observed-home\000CODEX_HOME=/observed-root\000"
      else if String.ends_with ~suffix:"/stat" path then begin
        incr stat_reads;
        let start = if !changing && !stat_reads mod 2 = 0 then "92" else "91" in
        Ok ("73 (codex) " ^ String.concat " "
          (List.init 20 (function 0 -> "S" | 19 -> start | _ -> "0")))
      end else Error Account_context.Not_found
  end in
  let target = `Assoc [ "id", `String "travel"; "context_revision", `String "target-rev";
    "roots", `Assoc [ "config", `String "/target-root" ];
    "env", `Assoc [ "CODEX_HOME", `String "/target-root" ];
    "unset", `List []; "retained_metadata", `String "opaque-field" ] in
  let runtime : Client_account.runtime = {
    proc = (module Proc); platform = "linux";
    process_env = [ "HOME", "/service-home"; "CODEX_HOME", "/service-root" ]; conf_dir = "/unused";
    profile = (fun ~account ~agent ~revision ->
      incr profiles;
      Alcotest.(check string) "selected client" "codex" agent;
      Alcotest.(check string) "selected target account" "travel" account;
      Alcotest.(check (option string)) "selected revision" (Some "target-rev") revision;
      Ok (Some target));
    bind_process = (fun ~source:_ _ -> Alcotest.fail "Linux must use procfs binding");
    query_process = (fun ~request:_ _ -> Alcotest.fail "Linux must not query Darwin confirmation");
    blocking_bool = (fun ~label:_ f -> f ());
  } in
  runtime, target, reads, profiles, changing

let observed = `Assoc [ "type", `String "codex"; "pid", `Int 73; "foreground", `Bool true ]

let distinct_contexts () =
  let runtime, expected_target, reads, profiles, _ = world () in
  let target = Account.target runtime ~account:(`String "travel") ~revision:(`String "target-rev")
    ~configuration_only:false |> ok in
  Alcotest.(check int) "target construction reads no process" 0 !reads;
  Alcotest.(check int) "target resolver called once" 1 !profiles;
  Alcotest.(check bool) "target envelope keeps all metadata" true
    (Account.target_json target = expected_target);
  let source = Account.observe_source runtime ~account:(`String "default") ~revision:`Null
    ~configuration_only:false ~observed ~source:None |> ok |> Account.source_json in
  Alcotest.(check bool) "observed source root never service or target root" true
    (field "config" (field "roots" source) = `String "/observed-root");
  let expected = Account_context.default_context "codex" [ "CODEX_HOME", "/observed-root" ] |> Result.get_ok in
  Alcotest.(check bool) "revision belongs to observed source" true
    (field "context_revision" source = `String expected.context_revision);
  Alcotest.(check bool) "process proof is retained" true
    (field "process_pid" source = `Int 73 && field "process_start" source = `String "91");
  Alcotest.(check int) "source default never resolves named target" 1 !profiles;
  Alcotest.(check bool) "source reads selected process environment" true (!reads >= 3);
  Alcotest.(check bool) "target revision cannot authorize default source" true
    (Result.is_error (Account.observe_source runtime ~account:(`String "default")
      ~revision:(`String "target-rev") ~configuration_only:false ~observed ~source:None))

let changed_source () =
  let runtime, _, _, _, changing = world () in
  changing := true;
  Alcotest.(check bool) "process incarnation change refuses source" true
    (Result.is_error (Account.observe_source runtime ~account:(`String "default") ~revision:`Null
      ~configuration_only:false ~observed ~source:None));
  let background = `Assoc [ "type", `String "codex"; "pid", `Int 73; "foreground", `Bool false ] in
  Alcotest.(check bool) "background source refuses" true
    (Result.is_error (Account.observe_source runtime ~account:(`String "default") ~revision:`Null
      ~configuration_only:false ~observed:background ~source:None))

let writer_refusal () =
  let runtime, _, _, _, _ = world () in
  let module Opencode = Client_account.Make (struct let name = "opencode" end) in
  Alcotest.(check bool) "no possible writer in complete empty snapshot" true
    (Opencode.profiles_idle runtime ~roots:[ "/target-root" ]);
  let module Unreadable = struct
    let euid () = 700
    let stat _ = Error Account_context.Other
    let read _ ~max:_ = Error Account_context.Other
    let list_dir _ = Error Account_context.Other
  end in
  Alcotest.(check bool) "uncertain writer snapshot never authorizes switching" false
    (Opencode.profiles_idle { runtime with proc = (module Unreadable) } ~roots:[ "/target-root" ]);
  Alcotest.(check bool) "unsupported client never approves writer observation" false
    (Account.profiles_idle runtime ~roots:[ "/target-root" ])

let receipt_peer () =
  let runtime, _, _, _, changing = world () in
  let module Opencode = Client_account.Make (struct let name = "opencode" end) in
  let identity = `Assoc [ "process_pid", `Int 73; "process_start", `String "91" ] in
  let observed = `Assoc [ "pid", `Int 73; "sid", `Int 100; "comm", `String "opencode";
    "pgrp", `Int 88; "tpgid", `Int 88; "incarnation", `String "91" ] in
  let context = `Assoc [ "env", `Assoc [ "CODEX_HOME", `String "/observed-root" ];
    "unset", `List [ `String "OPENCODE_CONFIG_CONTENT"; `String "OPENAI_API_KEY" ] ] in
  let matches identity = Opencode.receipt_peer_matches ~proc:runtime.proc
    ~identity ~observed ~shell_pid:(`Int 100) ~context in
  Alcotest.(check bool) "client owns selected environment and unset policy" true (matches identity);
  let extra = match identity with `Assoc fields -> `Assoc (fields @ [ "extra", `Bool true ]) | _ -> assert false in
  Alcotest.(check bool) "extra identity fields do not weaken exact binding" false (matches extra);
  changing := true;
  Alcotest.(check bool) "changed process proof refuses receipt" false (matches identity);
  Alcotest.(check bool) "unsupported client cannot approve this receipt" false
    (Account.receipt_peer_matches ~proc:runtime.proc ~identity ~observed ~shell_pid:(`Int 100) ~context)

let managed_reference () =
  let reference = `Assoc [ "backend", `String "codex"; "id", `String "travel";
    "context_revision", `String (String.make 64 'a') ] in
  Alcotest.(check bool) "canonical managed preset remains accepted" true
    (Client_registry.managed_reference Mesh_clients.registry ~preset:"codex" reference);
  Alcotest.(check bool) "yolo alias cannot widen managed launch permission" false
    (Client_registry.managed_reference Mesh_clients.registry ~preset:"codex-yolo" reference);
  let descriptor = Client_registry.client_capabilities Mesh_clients.registry
    |> field "clients" |> Yojson.Safe.Util.to_list
    |> List.find (fun row -> field "name" row = `String "codex") in
  Alcotest.(check bool) "managed declaration does not probe or widen reference validation" true
    (field "managed_launch" (field "account" descriptor) = `Bool true);
  Alcotest.(check bool) "both launch presets retain the same owner without authorizing the alias" true
    (field "presets" descriptor = `List [ `String "codex"; `String "codex-yolo" ]);
  Alcotest.(check bool) "another client cannot consume this reference" false
    (Client_registry.managed_reference Mesh_clients.registry ~preset:"claude" reference);
  let extra = match reference with `Assoc fields -> `Assoc (fields @ [ "extra", `Null ]) | _ -> assert false in
  Alcotest.(check bool) "reference retains its closed shape" false
    (Client_registry.managed_reference Mesh_clients.registry ~preset:"codex" extra)

let restart_policy () =
  let refusal client native = Client_registry.profile_restart_refusal Mesh_clients.registry ~known_agent:client ~native in
  Alcotest.(check (option string)) "Pi requires native profile mode" (Some G5_env.pi_unavailable) (refusal "pi" false);
  Alcotest.(check (option string)) "Pi native profile remains available" None (refusal "pi" true);
  List.iter (fun client -> Alcotest.(check (option string)) "other clients retain legacy restart policy" None
    (refusal client false)) [ "claude"; "codex"; "opencode"; "unregistered" ]

let () = Alcotest.run "client account contexts" [ "binding", [
  "distinct service, source and target", `Quick, distinct_contexts;
  "changed and background source", `Quick, changed_source;
  "writer checks refuse uncertainty", `Quick, writer_refusal;
  "receipt peer and environment policy", `Quick, receipt_peer;
  "managed preset and reference boundaries", `Quick, managed_reference;
  "declared account restart policy", `Quick, restart_policy;
] ]
