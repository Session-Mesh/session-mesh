(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Exercise the approved-action runner with the native request state machine.
   Only the actual session mutation is an injected outcome. *)

module Runner = G7b_session_actions
module R = Mesh_server_state.Session_requests
module Instant = Mesh_server_state.Instant
module Json = Yojson.Safe.Util

let now = Option.get (Instant.of_seconds 10.)
let request_id = String.make 24 'r'
let id = R.Request_id.key request_id
let claim_secret = String.make 32 's'

let jstr =
  Alcotest.testable
    (fun fmt value -> Format.pp_print_string fmt (Yojson.Safe.to_string value))
    Yojson.Safe.equal

let approved ~create =
  let action =
    if create then [ ("action", `String "create"); ("preset", `String "codex") ]
    else [ ("action", `String "switch_account"); ("account", `String "work") ]
  in
  let source =
    Option.get
      (R.Source.of_yojson
         (`Assoc
            [
              ("id", `String "alpha");
              ("created", `Float 1.);
              ("agent", `String "codex");
              ("cwd", `String "/work");
            ]))
  in
  let store, _ =
    match
      R.create (R.empty ()) ~now
        ~id:(Option.get (R.Request_id.of_token request_id))
        ~source ~body:(`Assoc action) ~enabled_agents:[ "codex" ]
        ~resumable:[ "codex" ] ?current_account:(R.Account.of_string "default")
        ()
    with
    | Ok value -> value
    | Error error -> Alcotest.fail (R.error_message error)
  in
  let store, grant =
    R.claim store ~now ~id
      ~tab_nonce:(Option.get (R.Tab_nonce.of_string (String.make 32 'a')))
      ~fresh:(Option.get (R.Lease_secret.of_token claim_secret)) ()
  in
  Alcotest.(check bool) "claim granted" true (Option.is_some grant);
  let approved_options = if create then Some [ "--search" ] else None in
  let options_revision = if create then Some "approved-revision" else None in
  let store, decision =
    R.decide store ~now ~id ~approve:true
      ~claim_nonce:(R.Lease_secret.key claim_secret)
      ?approved_options ?options_revision ()
  in
  let row = Option.get decision in
  Alcotest.(check string) "approved" "approved" (R.state_to_string row.state);
  store

let run ~create ~execute check =
  let store = ref (approved ~create) in
  let seen = ref 0 in
  let take_result (next, answer) =
    store := next;
    answer
  in
  let public_row = function
    | Some row -> R.public_to_yojson row
    | None -> Alcotest.fail "request not found"
  in
  let key received =
    Alcotest.(check string) "request id" request_id received;
    R.Request_id.key received
  in
  let module Env = struct
    type executing = R.view * string list option

    let executing_json (row, _) = R.public_to_yojson row

    let begin_execution received =
      Ok (take_result (R.begin_execution !store ~now ~id:(key received)))

    let status received =
      Ok (public_row (take_result (R.status !store ~now ~id:(key received))))

    let finish received outcome =
      let id = key received in
      let transition =
        match outcome with
        | Runner.Done result -> R.finish !store ~now ~id ~result ()
        | Runner.Execution_unknown _ -> Alcotest.fail "unexpected uncertain creation"
        | Runner.Failed { error; detail } ->
            let detail = Option.fold ~none:[] ~some:Json.to_assoc detail in
            R.finish !store ~now ~id ~error ~detail ()
      in
      Ok (public_row (take_result transition))

    let new_nonce () = "create-nonce"

    let execute (_, options) ~create_nonce =
      incr seen;
      execute ~options ~create_nonce

    let host ?timeout:_ _ = Ok (`List [])
    let list () = Ok []
    let flow_record _ = Alcotest.fail "unexpected flow record"
    let log _ = ()
  end in
  let module Action = Runner.Make (Env) in
  let run_once () =
    match Action.run_once request_id with
    | Ok row -> row
    | Error error -> Alcotest.fail (G7b_error.message error)
  in
  let first = run_once () in
  check first;
  Alcotest.check jstr "status replay" first (run_once ());
  Alcotest.(check int) "executed once" 1 !seen

let stale_interrupt () =
  let check error expected =
    run ~create:false ~execute:(fun ~options:_ ~create_nonce:_ -> Error error)
      (fun row ->
        Alcotest.check jstr "terminal failure" (`String "failed") (Json.member "state" row);
        Alcotest.check jstr "fresh selection only after confirmed release" expected
          (Json.member "result" row |> Json.member "code"))
  in
  let text = "Foreground became idle before interruption" in
  check (G7b_error.http ~cls:Released_stale_interrupt ~text Conflict) (`String "switch_interrupt_stale");
  check (G7b_error.conflict text) `Null

let failure error check =
  run ~create:false
    ~execute:(fun ~options ~create_nonce ->
      Alcotest.(check (option (list string))) "no launch options" None options;
      Alcotest.(check (option string)) "no create nonce" None create_nonce;
      Error error)
    (fun row ->
      Alcotest.check jstr "terminal failure" (`String "failed")
        (Json.member "state" row);
      let result = Json.member "result" row in
      Alcotest.check jstr "operator must inspect" (`Bool true)
        (Json.member "operator_action" result);
      Alcotest.check jstr "not retryable" (`Bool false)
        (Json.member "retryable" result);
      check result)

let check_copy ~remains ~uncertain result =
  Alcotest.check jstr "never claims rollback" (`Bool false)
    (Json.member "rolled_back" result);
  Alcotest.check jstr "target copy remains" (`Bool remains)
    (Json.member "target_copy_remains" result);
  Alcotest.check jstr "target copy uncertain" (`Bool uncertain)
    (Json.member "target_copy_uncertain" result)

let message result = Json.to_string (Json.member "error" result)

let fence_release () =
  let private_id = "private" in
  List.iter
    (fun (phase, remains) ->
      let outcome =
        Option.map
          (fun phase ->
            `Assoc
              [
                ("switch_phase", `String phase);
                ("target_copy_remains", `Bool remains);
                ("target_copy_uncertain", `Bool false);
              ])
          phase
      in
      failure
        (G7b_error.Fence_recovery_required
           {
             fence = `Assoc [ ("fence_id", `String private_id) ];
             message = "Release outcome uncertain";
             outcome;
           })
        (fun result ->
          Alcotest.check jstr "reported phase"
            (`String (Option.value phase ~default:"unknown"))
            (Json.member "switch_phase" result);
          Alcotest.check jstr "reported uncertainty"
            (`Bool (Option.is_none phase))
            (Json.member "target_copy_uncertain" result);
          Alcotest.check jstr "known copy state"
            (if Option.is_some phase then `Bool remains else `Null)
            (Json.member "target_copy_remains" result);
          let serialized = Yojson.Safe.to_string result in
          let contains fragment =
            let length = String.length fragment in
            let rec search offset =
              offset + length <= String.length serialized
              && (String.sub serialized offset length = fragment || search (offset + 1))
            in
            search 0
          in
          Alcotest.(check bool) "fence field stays internal" false (contains "fence_id");
          Alcotest.(check bool) "fence value stays internal" false (contains private_id);
          Alcotest.(check string)
            "public explanation"
            "Release outcome uncertain; inspect the session before explicit fence recovery."
            (message result)))
    [
      (Some "not_stopped", false);
      (Some "target_start_accepted", true);
      (None, false);
    ]

let failed_recovery () =
  List.iter
    (fun remains ->
      failure
        (G7b_error.recovery_failed ~target_copy_remains:remains ~name:"alpha"
           ~failure_code:(Some "carry_failed") ~message:"original failure" ())
        (fun result ->
          check_copy ~remains ~uncertain:false result;
          Alcotest.check jstr "original failure code" (`String "carry_failed")
            (Json.member "code" result);
          Alcotest.(check bool)
            "original failure in explanation" true
            (String.starts_with
               ~prefix:"Account switch failed: carry_failed: original failure."
               (message result));
          Alcotest.(check bool)
            "unverified source restart in explanation" true
            (String.ends_with
               ~suffix:"Source restart failed or could not be verified; inspect the session and request status before any further action."
               (message result))))
    [ false; true ]

let uncertain_carry () =
  List.iter
    (fun code ->
      let reason = "carry outcome unavailable" in
      List.iter
        (fun (error, warning) ->
          failure error (fun result ->
              check_copy ~remains:true ~uncertain:true result;
              Alcotest.(check bool) "possible remaining copy in explanation"
                true (warning (message result))))
        [
          ( G7b_error.switch_undone ~name:"alpha" ~code ~reason (),
            String.starts_with
              ~prefix:"The conversation resumed under account default, but target copy cleanup is uncertain. A copy may remain;" );
          ( G7b_error.recovery_failed ~name:"alpha" ~failure_code:code
              ~message:reason (),
            String.ends_with
              ~suffix:" A target copy may remain; inspect the target." );
        ])
    [
      Some "helper-unavailable";
      None;
      Some "carry_rollback_incomplete";
      Some "carry_restore_failed";
      Some "unexpected-code";
    ]

let unconfirmed_target () =
  failure (G7b_error.Target_start_unconfirmed "alpha") (fun result ->
      check_copy ~remains:true ~uncertain:false result;
      Alcotest.(check bool) "target may still be running" true
        (String.ends_with
           ~suffix:"The target agent may be running; inspect the session and target before further action."
           (message result)))

let completed_create_replays_status () =
  let result = `Assoc [ ("id", `String "created-once") ] in
  run ~create:true
    ~execute:(fun ~options ~create_nonce ->
      Alcotest.(check (option (list string)))
        "approved options" (Some [ "--search" ]) options;
      Alcotest.(check (option string))
        "create nonce" (Some "create-nonce") create_nonce;
      Ok result)
    (fun row ->
      Alcotest.check jstr "terminal success" (`String "completed")
        (Json.member "state" row);
      Alcotest.check jstr "stored result" result (Json.member "result" row))

let () =
  Alcotest.run "session action outcomes"
    [
      ( "approved actions",
        [
          Alcotest.test_case "released interruption permits a fresh selection" `Quick stale_interrupt;
          Alcotest.test_case "fence release reports known switch outcome"
            `Quick fence_release;
          Alcotest.test_case "failed recovery retains original cause" `Quick
            failed_recovery;
          Alcotest.test_case "uncertain carry never claims cleanup" `Quick
            uncertain_carry;
          Alcotest.test_case "unconfirmed target requires inspection" `Quick
            unconfirmed_target;
          Alcotest.test_case "completed create replays status" `Quick
            completed_create_replays_status;
        ] );
    ]
