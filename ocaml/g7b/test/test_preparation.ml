(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let context revision = `Assoc [
  "id", `String "selected"; "context_revision", `String revision;
  "env", `Assoc []; "unset", `List [];
]
let selected = ref (Some (context "first"))
let environment = ref (`Assoc [])
let preparations = ref 0
let activations = ref 0
let requests = ref []
let host_calls = Atomic.make 0
let fail_preparation = ref false
let notice = ref (Some None)
let host_error = ref None
let cancel_preparation = ref false
let seen_context = ref None
let managed_context revision = match context revision with
  | `Assoc fields -> `Assoc (("executable", `String "/managed/codex-launch") :: fields)
  | _ -> assert false
let managed = ref (managed_context "first")
let change_managed = ref false
let seen_command = ref ""

module Env = struct
  include Session_vectors.Env
  let default_launch_context _ = !selected
  let profile_launch_context ~account:_ ~known_agent:_ ~revision:_ = Ok !selected
  let managed_launch_context _ = Ok !managed
  let account_environment _ _ = Ok !environment
  let list () = Ok []
  let host ?timeout:_ request =
    ignore (Atomic.fetch_and_add host_calls 1);
    requests := request :: !requests;
    match !host_error with None -> Ok (`Assoc []) | Some error -> Error error
  let new_nonce () = "owned-nonce"
  let prepare_launch ~known_agent:_ ~command ~cwd:_ context ~fresh:_ =
    incr preparations;
    seen_context := context;
    seen_command := command;
    if !change_managed then managed := managed_context "changed";
    if !cancel_preparation then Error G7b_error.Cancelled
    else if !fail_preparation then Error (G7b_error.conflict "client refused preparation")
    else Ok { G7b_launch.command = "prepared-command"; notice = !notice;
              hooks = Some { id = None } }
  let claude_launch_command ~command ~nonce ~cwd:_ ~account_env:_ =
    incr activations;
    Alcotest.(check bool) "activation receives the selected nonce" true (nonce = `String "owned-nonce");
    Ok command
  let activate_launch ~known_agent ~command ~nonce ~cwd ~account_env =
    match known_agent with
    | Some "claude" -> claude_launch_command ~command ~nonce:(`String nonce) ~cwd ~account_env
    | Some _ | None -> Ok command
end
module Session = G7b_session.Make (Env)

let start () : G7b_launch.start = {
  (G7b_launch.start ~base:"owned" ~cwd:"/work") with
  known_agent = Some "fixture-cli"; command = Some "original-command";
  notice = Some "previous-notice";
}
let reset () =
  Double.reset (`Assoc []);
  selected := Some (context "first"); environment := `Assoc [];
  preparations := 0; activations := 0; requests := []; fail_preparation := false;
  notice := Some None; host_error := None; cancel_preparation := false; seen_context := None;
  managed := managed_context "first"; change_managed := false; seen_command := "";
  Atomic.set host_calls 0
let get = function Ok value -> value | Error error -> Alcotest.fail (G7b_error.message error)
let conflict = function
  | Error (G7b_error.Http { status = Conflict; _ }) -> ()
  | Error _ | Ok _ -> Alcotest.fail "expected a conflict before starting anything"
let member key value = Yojson.Safe.Util.member key value

let single_use () =
  reset ();
  let input = start () in
  let prepared = get (Session.prepare_session input) in
  Alcotest.(check int) "prepare once before creation" 1 !preparations;
  Alcotest.(check int) "preparation never starts a process" 0 (List.length !requests);
  ignore (get (Session.new_session ~prepared input));
  Alcotest.(check int) "creation reuses the resource" 1 !preparations;
  Alcotest.(check int) "one host request" 1 (List.length !requests);
  Alcotest.(check bool) "exact prepared command reaches the host" true
    (member "command" (List.hd !requests) = `String "prepared-command [ctx:selected]");
  conflict (Session.new_session ~prepared input);
  Alcotest.(check int) "consumed preparation cannot start twice" 1 (List.length !requests)

let parallel_consumption () =
  reset ();
  let input = start () in
  let prepared = get (Session.prepare_session input) in
  let release = Atomic.make false in
  let compete () =
    while not (Atomic.get release) do Domain.cpu_relax () done;
    Session.new_session ~prepared input
  in
  let first = Domain.spawn compete and second = Domain.spawn compete in
  Atomic.set release true;
  let results = [ Domain.join first; Domain.join second ] in
  Alcotest.(check int) "one creation admitted across parallel domains" 1
    (List.length (List.filter Result.is_ok results));
  Alcotest.(check int) "one actual host call across parallel domains" 1 (Atomic.get host_calls);
  Alcotest.(check int) "parallel consumption does not prepare again" 1 !preparations

let changed_context () =
  reset ();
  let input = start () in
  let prepared = get (Session.prepare_session input) in
  selected := Some (context "replaced");
  conflict (Session.new_session ~prepared input);
  Alcotest.(check int) "changed account never starts" 0 (List.length !requests);
  Alcotest.(check int) "changed account never re-prepares" 1 !preparations

let context_presence_changed () =
  List.iter (fun (before, after) ->
    reset (); selected := before;
    let input = start () in
    let prepared = get (Session.prepare_session input) in
    selected := after;
    conflict (Session.new_session ~prepared input);
    Alcotest.(check int) "appearing or disappearing context never starts" 0 (List.length !requests))
    [ None, Some (context "first"); Some (context "first"), None ]

let named_account () =
  reset ();
  let input = { (start ()) with account = Some "selected"; account_revision = Some "first" } in
  let prepared = get (Session.prepare_session input) in
  Alcotest.(check bool) "preparation receives selected account context" true (!seen_context = !selected);
  ignore (get (Session.new_session ~prepared input));
  Alcotest.(check int) "named account launches once" 1 (List.length !requests)

let empty_command () =
  List.iter (fun command ->
    reset ();
    let input = { (start ()) with command } in
    let prepared = get (Session.prepare_session input) in
    ignore (get (Session.new_session ~prepared input));
    Alcotest.(check int) "empty command has no client preparation" 0 !preparations;
    Alcotest.(check bool) "empty command remains unchanged" true
      (member "command" (List.hd !requests) = (match command with None -> `Null | Some text -> `String text)))
    [ None; Some "" ]

let consumed_after_host_failure () =
  let failures = [ G7b_error.Cancelled; G7b_error.bad_request "host refused";
    G7b_error.http ~cls:Host_not_reached ~text:"not sent" Service_unavailable;
    G7b_error.unavailable "reply lost" ] in
  List.iter (fun error ->
    reset ();
    let input = start () in
    let prepared = get (Session.prepare_session input) in
    host_error := Some error;
    (match Session.new_session ~prepared input with Error _ -> () | Ok _ -> Alcotest.fail "host failure was ignored");
    host_error := None;
    conflict (Session.new_session ~prepared input);
    Alcotest.(check int) "host failure cannot replay creation" 1 (List.length !requests);
    Alcotest.(check int) "host failure cannot prepare again" 1 !preparations) failures

let preparation_cancelled () =
  reset (); cancel_preparation := true;
  (match Session.prepare_session (start ()) with
  | Error G7b_error.Cancelled -> () | Error _ | Ok _ -> Alcotest.fail "preparation cancellation was swallowed");
  Alcotest.(check int) "cancelled preparation never starts" 0 (List.length !requests)

let changed_environment () =
  reset ();
  selected := None;
  environment := `Assoc [ "HOME", `String "/first" ];
  let input = start () in
  let prepared = get (Session.prepare_session input) in
  environment := `Assoc [ "HOME", `String "/second" ];
  conflict (Session.new_session ~prepared input);
  Alcotest.(check int) "ambient account change never starts" 0 (List.length !requests)

let changed_phase () =
  reset ();
  let refusing = G7b_launch.Phase.make ~check:(fun () -> Error (G7b_error.conflict "phase refused")) in
  let accepting = G7b_launch.Phase.make ~check:(fun () -> Ok ()) in
  let input = { (start ()) with standby_phase = Some refusing } in
  let prepared = get (Session.prepare_session input) in
  conflict (Session.new_session ~prepared { input with standby_phase = Some accepting });
  Alcotest.(check int) "a substituted guard never starts" 0 (List.length !requests)

let changed_request () =
  let changes = [
    (fun s -> { s with G7b_launch.command = Some "another-command" });
    (fun s -> { s with G7b_launch.cwd = "/another" });
    (fun s -> { s with G7b_launch.known_agent = Some "another-client" });
    (fun s -> { s with G7b_launch.fresh = true });
  ] in
  List.iter (fun change ->
    reset ();
    let input = start () in
    let prepared = get (Session.prepare_session input) in
    conflict (Session.new_session ~prepared (change input));
    Alcotest.(check int) "changed request never starts" 0 (List.length !requests)) changes

let refusal () =
  reset ();
  fail_preparation := true;
  conflict (Session.prepare_session (start ()));
  Alcotest.(check int) "refusal never starts" 0 (List.length !requests)

let notice_metadata () =
  List.iter (fun use_ticket -> List.iter (fun (update, expected) ->
    reset (); notice := update;
    let input = start () in
    let prepared = if use_ticket then Some (get (Session.prepare_session input)) else None in
    ignore (get (Session.new_session ?prepared input));
    let request = List.hd !requests in
    Alcotest.(check int) "ordinary and retained preparation each run once" 1 !preparations;
    Alcotest.(check bool) "notice update semantics preserved" true
      (member "notice" (member "meta" request) = expected))
    [ None, `String "previous-notice"; Some None, `Null; Some (Some "new-notice"), `String "new-notice" ])
    [ false; true ]

let standby_hooks () =
  reset ();
  let input = { (start ()) with command = None;
    vibe = Some { vibe_command = "must-not-be-run"; hooks = Some "vibe-owned-hook" } } in
  ignore (get (Session.new_session input));
  let request = List.hd !requests in
  Alcotest.(check int) "empty standby does not prepare a command" 0 !preparations;
  Alcotest.(check bool) "empty standby does not run retained command text" true (member "command" request = `Null);
  Alcotest.(check bool) "empty standby retains resource metadata" true
    (member "vibe_hooks" (member "meta" request) = `String "vibe-owned-hook")

let activation_order () =
  reset ();
  let input = { (start ()) with known_agent = Some "claude" } in
  let prepared = get (Session.prepare_session input) in
  Alcotest.(check int) "no activation during preparation" 0 !activations;
  ignore (get (Session.new_session ~prepared input));
  Alcotest.(check int) "one nonce-bound activation" 1 !activations

let conflicting_managed_input () =
  reset ();
  let input = start () in
  let prepared = get (Session.prepare_session input) in
  let extra = { G7b_session.managed_profile = Some (`Assoc []) } in
  conflict (Session.new_session ~prepared ~extra input);
  Alcotest.(check int) "conflicting preparations never start" 0 (List.length !requests)

let managed_launch () =
  reset ();
  let input = { (start ()) with known_agent = Some "codex" } in
  let extra = { G7b_session.managed_profile = Some (`Assoc []) } in
  ignore (get (Session.new_session ~extra input));
  Alcotest.(check string) "managed executable replaces original command before preparation"
    "/managed/codex-launch" !seen_command;
  Alcotest.(check bool) "preparation receives managed context" true (!seen_context = Some !managed);
  Alcotest.(check int) "managed command prepared once" 1 !preparations;
  Alcotest.(check int) "managed command launched once" 1 (List.length !requests)

let managed_context_changed () =
  reset (); change_managed := true;
  let input = { (start ()) with known_agent = Some "codex" } in
  let extra = { G7b_session.managed_profile = Some (`Assoc []) } in
  conflict (Session.new_session ~extra input);
  Alcotest.(check int) "managed context changed before creation never starts" 0 (List.length !requests)

let terminations = ref 0
let change_after_stop = ref false
module Adopt_env = struct
  include Adopt_vectors.Adopt_env
  type preparation = Session.preparation
  let prepare_session = Session.prepare_session
  let new_session ~prepared start = Session.new_session ~prepared start
  let host ?timeout:_ _ = Ok (`List [])
  let resume_argv _ = Ok [ "fixture-cli" ]
  let is_dir _ = true
  let is_home_directory _ = false
  let read_stat _ = Ok `Null
  let terminate _ =
    incr terminations;
    if !change_after_stop then selected := Some (context "changed-after-stop");
    Ok `Gone
end
module Adopt = G7b_adopt.Make (Adopt_env)
let target = `Assoc [ "cwd", `String "/work"; "agent", `Assoc [
  "type", `String "fixture-cli"; "pid", `Int 123;
] ]

let adoption_refusal_keeps_process () =
  reset (); terminations := 0; change_after_stop := false;
  let state = G7b_adopt.create () in
  fail_preparation := true;
  conflict (Adopt.resume_target state target);
  Alcotest.(check int) "failed preparation preserves running process" 0 !terminations;
  fail_preparation := false;
  ignore (get (Adopt.resume_target state target));
  Alcotest.(check int) "failed attempt releases resuming lock" 1 !terminations;
  Alcotest.(check int) "successful attempt prepares only once" 2 !preparations;
  Alcotest.(check int) "one actual creation" 1 (List.length !requests)

let adoption_context_changed_after_stop () =
  reset (); terminations := 0; change_after_stop := true;
  (match Adopt.resume_target (G7b_adopt.create ()) target with
  | Error (G7b_error.Http { status = Service_unavailable; text = Some message; _ }) ->
      Alcotest.(check bool) "reports that the original process is stopped" true
        (String.starts_with ~prefix:"The agent is stopped but the restart failed" message)
  | Error _ | Ok _ -> Alcotest.fail "changed context must refuse the restart");
  Alcotest.(check int) "the original process was stopped once" 1 !terminations;
  Alcotest.(check int) "context change never re-prepares" 1 !preparations;
  Alcotest.(check int) "context change never starts" 0 (List.length !requests);
  change_after_stop := false

let () = Alcotest.run "bound session preparation" [ "binding", [
  "one preparation, one creation", `Quick, single_use;
  "parallel domains consume once", `Quick, parallel_consumption;
  "changed account context", `Quick, changed_context;
  "appearing or disappearing context", `Quick, context_presence_changed;
  "named account", `Quick, named_account;
  "empty command", `Quick, empty_command;
  "consumed after host failure", `Quick, consumed_after_host_failure;
  "cancelled preparation", `Quick, preparation_cancelled;
  "changed account environment", `Quick, changed_environment;
  "changed standby phase", `Quick, changed_phase;
  "changed request", `Quick, changed_request;
  "client refusal", `Quick, refusal;
  "notice metadata", `Quick, notice_metadata;
  "empty standby hook metadata", `Quick, standby_hooks;
  "nonce-dependent activation", `Quick, activation_order;
  "managed preparation conflict", `Quick, conflicting_managed_input;
  "ordinary managed executable and context", `Quick, managed_launch;
  "ordinary managed context changes", `Quick, managed_context_changed;
  "adoption failure keeps running process", `Quick, adoption_refusal_keeps_process;
  "adoption changed context after stop", `Quick, adoption_context_changed_after_stop;
] ]
