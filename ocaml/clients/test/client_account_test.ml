(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Account = Client_account.Make (struct let name = "codex" end)
module Pi = Client_account.Make (struct let name = "pi" end)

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

type pi_probe =
  | Pi_overlay
  | Pi_probe_none
  | Pi_null_overlay
  | Pi_malformed_overlay
  | Pi_foreign_overlay
  | Pi_probe_error
  | Pi_changed_incarnation

let with_pi_overlay_tree f =
  let root = Filename.temp_file "mesh-pi-account-" "" in
  Sys.remove root;
  Unix.mkdir root 0o700;
  let conf_dir = Filename.concat root "conf" in
  let profile = Filename.concat root "profile" in
  let history = Filename.concat root "history" in
  let overlay_root = Filename.concat conf_dir "pi-agent-overlays" in
  let overlay = Filename.concat overlay_root "session-test" in
  let profile_sessions = Filename.concat profile "sessions" in
  let create path = Unix.mkdir path 0o700 in
  create conf_dir;
  create profile;
  create profile_sessions;
  create history;
  create overlay_root;
  create overlay;
  Unix.symlink profile_sessions (Filename.concat overlay "sessions");
  Fun.protect
    ~finally:(fun () ->
      Unix.unlink (Filename.concat overlay "sessions");
      Unix.rmdir overlay;
      Unix.rmdir overlay_root;
      Unix.rmdir profile_sessions;
      Unix.rmdir profile;
      Unix.rmdir history;
      Unix.rmdir conf_dir;
      Unix.rmdir root)
    (fun () -> f ~conf_dir ~profile ~history ~overlay_root ~overlay)

let pi_context ~profile ~history =
  `Assoc
    [ ("id", `String "travel");
      ("context_revision", `String "target-rev");
      ("roots", `Assoc [ ("config", `String profile); ("history", `String history) ]);
      ("unset", `List [ `String "PROVIDER_API_KEY" ]);
      ("retained_metadata", `String "opaque") ]

let pi_source = `Assoc [ ("pid", `Int 700); ("last_input", `Float 10.) ]
let pi_observed =
  `Assoc [ ("type", `String "pi"); ("pid", `Int 701); ("foreground", `Bool true) ]

let darwin_pi_runtime ~conf_dir ~profile ~history ?(probe = Pi_overlay)
    ?(revision_matches = true) ?(binds = true) ?(bound_pid = 701)
    ?(bound_incarnation = "1700000000123456") ?(real_overlay = "") () =
  let base, _, _, _, _ = world () in
  let context = pi_context ~profile ~history in
  let bind_calls = ref 0 and query_calls = ref 0 and identity = ref true in
  let expected_overlay = if real_overlay = "" then
      Filename.concat (Filename.concat conf_dir "pi-agent-overlays") "session-test"
    else real_overlay in
  let runtime =
    { base with
      platform = "darwin";
      conf_dir;
      profile = (fun ~account ~agent ~revision ->
        Alcotest.(check string) "target account" "travel" account;
        Alcotest.(check string) "target agent" "pi" agent;
        if revision_matches then
          Alcotest.(check (option string)) "pinned target revision" (Some "target-rev") revision;
        Ok (if revision_matches then Some context else None));
      bind_process = (fun ~source observed ->
        incr bind_calls;
        identity := source = pi_source && observed = pi_observed;
        if not binds then Error (G7b_error.conflict "process binding unavailable")
        else Ok (`Assoc [ ("agent_pid", `Int bound_pid);
                          ("agent_incarnation", `String bound_incarnation);
                          ("agent_input_at", `Float 10.) ]));
      query_process = (fun ~request args ->
        incr query_calls;
        identity := !identity
          && request = `Assoc [ ("history", `String history);
                                ("overlay_root", `String (Filename.concat conf_dir "pi-agent-overlays"));
                                ("unset", `List [ `String "PROVIDER_API_KEY" ]) ]
          && args = [ "observe-pi-overlay"; string_of_int bound_pid; bound_incarnation ];
        if !identity then
          match probe with
          | Pi_overlay -> Ok (Some (`Assoc [ ("overlay", `String expected_overlay) ]))
          | Pi_probe_none | Pi_changed_incarnation -> Ok None
          | Pi_null_overlay -> Ok (Some (`Assoc [ ("overlay", `Null) ]))
          | Pi_malformed_overlay -> Ok (Some (`Assoc [ ("unexpected", `String expected_overlay) ]))
          | Pi_foreign_overlay ->
              Ok (Some (`Assoc [ ("overlay", `String (Filename.concat conf_dir "outside-overlay")) ]))
          | Pi_probe_error -> Error (G7b_error.conflict "native probe unavailable")
        else Error (G7b_error.conflict "unexpected native probe arguments"));
      blocking_bool = (fun ~label f ->
        Alcotest.(check string) "profile overlay check" "pi-overlay" label;
        f ()); }
  in
  runtime, context, bind_calls, query_calls, identity

let observe_pi runtime ?(source = Some pi_source) ?(revision = "target-rev") () =
  Pi.observe_source runtime ~account:(`String "travel") ~revision:(`String revision)
    ~configuration_only:false ~observed:pi_observed ~source

let pi_darwin_overlay_success () =
  with_pi_overlay_tree (fun ~conf_dir ~profile ~history ~overlay_root:_ ~overlay ->
    let runtime, context, bind_calls, query_calls, identity =
      darwin_pi_runtime ~conf_dir ~profile ~history () in
    let result = observe_pi runtime () |> ok |> Pi.source_json in
    Alcotest.(check int) "process was bound once" 1 !bind_calls;
    Alcotest.(check int) "native Pi overlay was queried once" 1 !query_calls;
    Alcotest.(check bool) "query uses the bound process identity" true !identity;
    Alcotest.(check bool) "accepted context retains exact roots and metadata" true
      (field "roots" result = field "roots" context
       && field "retained_metadata" result = field "retained_metadata" context);
    Alcotest.(check int) "bound process pid retained" 701
      (Yojson.Safe.Util.to_int (field "process_pid" result));
    Alcotest.(check string) "bound process incarnation retained" "1700000000123456"
      (Yojson.Safe.Util.to_string (field "process_start" result));
    Alcotest.(check bool) "fixture overlay is the selected private profile" true
      (Client_account.overlay_matches ~overlay ~conf_dir ~profile))

let pi_darwin_overlay_refusals () =
  with_pi_overlay_tree (fun ~conf_dir ~profile ~history ~overlay_root:_ ~overlay ->
    let refuses ?(source = Some pi_source) ?(revision = "target-rev")
        ?(probe = Pi_overlay) ?(revision_matches = true) ?(binds = true)
        ?(bound_pid = 701) ?(bound_incarnation = "1700000000123456")
        ?(real_overlay = overlay) label () =
      let runtime, _, bind_calls, query_calls, _ =
        darwin_pi_runtime ~conf_dir ~profile ~history ~probe ~revision_matches
          ~binds ~bound_pid ~bound_incarnation ~real_overlay ()
      in
      Alcotest.(check bool) label false (Result.is_ok (observe_pi runtime ~source ~revision ()));
      runtime, !bind_calls, !query_calls
    in
    let _, binds, queries = refuses ~source:None "missing source identity" () in
    Alcotest.(check int) "no binding without a source" 0 binds;
    Alcotest.(check int) "no probe without a source" 0 queries;
    let _, binds, queries = refuses ~binds:false "process preparation refused" () in
    Alcotest.(check int) "binding attempted" 1 binds;
    Alcotest.(check int) "no probe after binding failure" 0 queries;
    let _, _, queries = refuses ~probe:Pi_changed_incarnation "changed incarnation refused" () in
    Alcotest.(check int) "native rejects stale incarnation" 1 queries;
    List.iter
      (fun (probe, label) ->
        ignore (refuses ~probe label ()))
      [ Pi_probe_none, "unavailable probe refused";
        Pi_null_overlay, "null overlay refused";
        Pi_malformed_overlay, "malformed probe refused";
        Pi_probe_error, "probe error refused";
        Pi_foreign_overlay, "overlay outside private root refused" ];
    ignore (refuses ~bound_pid:702 "binding PID mismatch refused" ());
    ignore (refuses ~bound_incarnation:"not-an-incarnation" "malformed binding refused" ());
    let _, binds, queries = refuses ~revision_matches:false "stale roots revision refused" () in
    Alcotest.(check int) "no bind after roots revision mismatch" 0 binds;
    Alcotest.(check int) "no process query after roots revision mismatch" 0 queries)

let () = Alcotest.run "client account contexts" [ "binding", [
  "distinct service, source and target", `Quick, distinct_contexts;
  "changed and background source", `Quick, changed_source;
  "writer checks refuse uncertainty", `Quick, writer_refusal;
  "receipt peer and environment policy", `Quick, receipt_peer;
  "managed preset and reference boundaries", `Quick, managed_reference;
  "declared account restart policy", `Quick, restart_policy;
  "Darwin Pi profile overlay observation", `Quick, pi_darwin_overlay_success;
  "Darwin Pi profile overlay refusals", `Quick, pi_darwin_overlay_refusals;
] ]
