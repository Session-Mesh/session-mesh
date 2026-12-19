(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Double

module Runtime_client = struct
  include Mesh_clients.Pi
  let agent = None
  let name = "fixture-runtime"
  let presets = [ name ]
end
module Receipt_client = struct
  include Mesh_clients.Opencode
  let agent = None
  let name = "fixture-receipt"
  let presets = [ name ]
end
module Direct_client = struct
  include Mesh_clients.Claude
  let agent = None
  let name = "fixture-direct"
  let presets = [ name ]
  module Account = struct
    include Mesh_clients.Claude.Account
    let profile_policy = Option.map (fun policy -> { policy with G7b_launch.backend = name }) profile_policy
  end
end

let registry = Client_registry.create ~required:[]
  [ (module Runtime_client); (module Receipt_client); (module Direct_client) ]

module Env = struct
  include Relaunch_vectors.Env
  let client_policy = Client_registry.policy registry
  type resume_runtime = string * json
  let prepare_resume_runtime ~known_agent context =
    record [ `String "client_runtime"; `String known_agent; field context "id" ];
    Result.map (fun runtime -> known_agent, runtime) (pi_runtime context)
  let resume_runtime_command command (client, runtime) session_dir =
    record [ `String "client_runtime_command"; `String client; session_dir ];
    pi_command command runtime session_dir
  let receipt_command ~known_agent ~command ~cwd context =
    record [ `String "client_receipt_command"; `String known_agent ];
    opencode_command ~command ~cwd context
  let receipt_peer_matches ~known_agent ~identity ~observed ~shell_pid context =
    record [ `String "client_peer"; `String known_agent ];
    Relaunch_vectors.Env.receipt_peer_matches ~known_agent ~identity ~observed ~shell_pid context
  let read_receipt_route ~known_agent address identity =
    record [ `String "client_route"; `String known_agent ];
    Relaunch_vectors.Env.read_receipt_route ~known_agent address identity
  let resume_argv ~kind ~session_id ~original_command context =
    record [ `String "client_resume"; `String kind ];
    Relaunch_vectors.Env.resume_argv ~kind ~session_id ~original_command context
  let clear_session ~known_agent ~nonce:_ =
    record [ `String "client_clear"; `String known_agent ]; Ok ()
  let activate_command ~known_agent ~command ~nonce:_ ~cwd:_ ~account_env:_ =
    record [ `String "client_activate"; `String known_agent ]; Ok command
  let resume_listener ~operation ~conversation ~verify_peer body =
    let result = Relaunch_vectors.Env.resume_listener ~operation ~conversation ~verify_peer body in
    (match result with Ok () -> record [ `String "client_report_accepted" ] | Error _ -> ());
    result
end
module R = G7b_relaunch.Make (Env)
module Adopt = G7b_adopt.Make (struct
  include Adopt_vectors.Adopt_env
  let client_policy = Client_registry.policy registry
  let idle_refusal = Client_registry.idle_refusal registry
  let looks_idle = Client_registry.looks_idle_json registry ~wall
  let resume_refusal = Client_registry.adoption_refusal registry
end)
module Create = G7b_switch.Make (struct
  include Switch_vectors.Env
  let agent_enabled preset = Option.is_some (Client_registry.named_preset registry preset)
  let agent_type preset = Ok preset
  let resumable _ = true
  let client_policy = Client_registry.policy registry
  let choose_session = Client_registry.choose_session registry
  let profile_policy = Client_registry.profile_policy registry
  let profile_policies () = Client_registry.profile_policies registry
  let settings_available ~known_agent =
    match Client_registry.named registry known_agent with
    | Some (module Client) -> Client.Settings.available
    | None -> false
end)
module Routes = G7b_action_routes.Make (struct
  include Route_vectors.Env
  let profile_policy = Client_registry.profile_policy registry
  let profile_policies () = Client_registry.profile_policies registry
end)

let rec rename original replacement = function
  | `String name when name = original -> `String replacement
  | `String text when String.starts_with ~prefix:(original ^ " ") text ->
      `String (replacement ^ String.sub text (String.length original) (String.length text - String.length original))
  | `Assoc fields -> `Assoc (List.map (fun (key, value) -> key, rename original replacement value) fields)
  | `List values -> `List (List.map (rename original replacement) values)
  | value -> value

let run ~original ~client ~receipt =
  let cases = Yojson.Safe.from_file "vectors/native.json" |> Yojson.Safe.Util.member "cases" |> Yojson.Safe.Util.to_list in
  let selected = List.find (fun row -> field row "name" = `String ("native/" ^ original)) cases in
  let selected = rename original client selected in
  reset selected;
  let args = field selected "args" and s = Relaunch_vectors.s and so = Relaunch_vectors.so in
  let source = field args "source" and sw = field args "switch" in
  let carry =
    if receipt then G7b_relaunch.Carry_fenced (fun fence ->
      record [ `String "carry"; G7b_relaunch.Fence.to_json fence ];
      match outcome (stub "carry") with
      | Ok (`List [ request; conversation ]) -> Ok (request, conversation)
      | Ok _ -> Ok (`Null, `Null)
      | Error error -> Error error)
    else G7b_relaunch.Carry (fun () -> record [ `String "carry" ]; unit_of (stub "carry"))
  in
  let switch = G7b_relaunch.Native {
    target = so sw "target"; carry; source_context = field sw "source_context";
    target_context = field sw "target_context"; request_id = s sw "request_id"; operator = false; interrupt = false;
  } in
  let result = R.replace_session ~switch ~old_name:(s source "name") ~old_created:(field source "created")
    ~base:(s source "name") ~cwd:(s args "cwd") ~command:(s args "command")
    ~agent:(Some client) ~known_agent:client ~account:(so args "account") ~source () in
  (match result with Ok _ -> () | Error error -> Alcotest.fail (G7b_error.message error));
  Alcotest.(check (list string)) "stop/start holder proof remains valid" [] (hold_violations ());
  List.rev !trace

let head = function `List (`String name :: _) -> name | _ -> ""
let index predicate rows =
  match List.find_index predicate rows with Some index -> index | None -> Alcotest.fail "expected trace event missing"
let operation name = function
  | `List (`String "host" :: request :: _) -> field request "op" = `String name
  | _ -> false

let common client rows =
  Alcotest.(check bool) "resume argv uses registered custom name" true
    (List.mem (`List [ `String "client_resume"; `String client ]) rows);
  let clear = index (fun row -> head row = "client_clear") rows
  and activate = index (fun row -> head row = "client_activate") rows in
  Alcotest.(check bool) "in-place cleanup precedes activation" true (clear < activate);
  let start = List.find (operation "start_if") rows in
  let request = match start with `List (_ :: request :: _) -> request | _ -> assert false in
  Alcotest.(check bool) "start metadata retains custom identity" true
    (field (field request "meta") "known_agent" = `String client)

let prepared_resume () =
  let rows = run ~original:"pi" ~client:Runtime_client.name ~receipt:false in
  common Runtime_client.name rows;
  let prepared = List.find (fun row -> head row = "prepared_launch") rows in
  Alcotest.(check bool) "launch uses source context" true
    (match prepared with `List [ _; _; _; _; context ] -> field context "id" = `String "home" | _ -> false);
  let runtime = index (fun row -> head row = "client_runtime") rows
  and stop = index (operation "stop_agent_if") rows in
  Alcotest.(check bool) "private target runtime prepared before stop" true (runtime < stop);
  Alcotest.(check bool) "target history stays separate from source" true
    (List.mem (`List [ `String "client_runtime_command"; `String Runtime_client.name; `String "/acc/work/h" ]) rows)

let receipt_report () =
  let rows = run ~original:"opencode" ~client:Receipt_client.name ~receipt:true in
  common Receipt_client.name rows;
  Alcotest.(check bool) "receipt preparation uses custom name" true
    (List.mem (`List [ `String "client_receipt_command"; `String Receipt_client.name ]) rows);
  Alcotest.(check bool) "source route and target peer use the custom declaration" true
    (List.mem (`List [ `String "client_route"; `String Receipt_client.name ]) rows
     && List.mem (`List [ `String "client_peer"; `String Receipt_client.name ]) rows);
  let checkpoint = index (fun row -> head row = "write_checkpoint") rows
  and accepted = index (fun row -> head row = "client_report_accepted") rows in
  Alcotest.(check bool) "durable checkpoint precedes report acceptance" true (checkpoint < accepted)

let standby_activation () =
  let cases = Yojson.Safe.from_file "vectors/relaunch.json" |> Yojson.Safe.Util.member "cases" |> Yojson.Safe.Util.to_list in
  let selected = List.find (fun row -> field row "name" = `String "replace_session/in-place") cases in
  let selected = rename "claude" Direct_client.name selected in
  reset selected;
  let args = field selected "args" and s = Relaunch_vectors.s and so = Relaunch_vectors.so in
  let source = field args "source" in
  let result = R.replace_session ~old_name:(s source "name") ~old_created:(field source "created")
    ~base:(s source "name") ~cwd:(s args "cwd") ~command:(s args "command")
    ~agent:(Some Direct_client.name) ~known_agent:Direct_client.name ~account:(so args "account") ~source () in
  (match result with Ok _ -> () | Error error -> Alcotest.fail (G7b_error.message error));
  let rows = List.rev !trace in
  Alcotest.(check int) "standby activates exactly once" 1
    (List.length (List.filter (fun row -> head row = "client_activate") rows));
  Alcotest.(check bool) "standby never clears the active endpoint" false
    (List.exists (fun row -> head row = "client_clear") rows);
  let retire = index (operation "kill_if") rows
  and activate = index (fun row -> head row = "client_activate") rows in
  Alcotest.(check bool) "source retirement precedes standby activation" true (retire < activate)

let adoption_activity () =
  reset (`Assoc []);
  let observed = `Assoc [ "type", `String Direct_client.name; "status", `String "waiting" ] in
  Alcotest.(check bool) "adoption recognizes registered custom activity policy" true
    (Adopt.looks_idle observed = Ok true);
  let invalid = `Assoc [ "type", `List [] ] in
  Alcotest.(check bool) "unhashable legacy type still refuses" true
    (Adopt.looks_idle invalid = Error (G7b_error.Crash "TypeError: unhashable type"))

let approved_creation () =
  let cases = Yojson.Safe.from_file "vectors/switch.json" |> Yojson.Safe.Util.member "cases" |> Yojson.Safe.Util.to_list in
  let selected = List.find (fun row -> field row "name" = `String "exec/create") cases in
  let check client ~fresh ~conversation =
    reset (rename "claude" client selected);
    let args = field !case "args" in
    (match Create.execute (field args "item") ~create_nonce:(Relaunch_vectors.so args "nonce") with
     | Ok _ -> () | Error error -> Alcotest.fail (G7b_error.message error));
    let start = List.find_map (function
      | `List [ `String "new_session"; start ] -> Some start
      | _ -> None) (List.rev !trace) |> Option.get in
    Alcotest.(check bool) "registered client identity reaches the launch" true
      (field start "known_agent" = `String client);
    Alcotest.(check bool) "fresh preparation comes from the declaration" fresh
      (field start "fresh" = `Bool true);
    Alcotest.(check bool) "conversation selection comes from the declaration" true
      (if conversation then match field start "conversation" with
       | `List [ `String owner; `String sid; `String "launch:session_id" ] ->
           owner = client && sid = "11111111-2222-4333-8444-555555555555"
       | _ -> false
       else field start "conversation" = `Null);
    Alcotest.(check bool) "creation never stops another session" false
      (List.exists (operation "stop_agent_if") !trace)
  in
  check Direct_client.name ~fresh:false ~conversation:true;
  check Receipt_client.name ~fresh:true ~conversation:false

let declared_settings () =
  reset (`Assoc []);
  let source = `Assoc [ "agent", `String Direct_client.name ] in
  let conversation = `String "11111111-2222-4333-8444-555555555555" in
  let entry = `Assoc [ "cwd", `String "/w"; "agent", `Assoc [
    "type", `String Direct_client.name; "session_id", conversation;
    "identity_source", `String "launch:session_id" ] ] in
  Alcotest.(check bool) "registered settings support admits the exact conversation" true
    (Create.session_control_conversation source (Some entry) = Some conversation);
  Alcotest.(check bool) "unsupported settings stay refused" true
    (Create.session_control_conversation (`Assoc [ "agent", `String Receipt_client.name ]) (Some entry) = None)

let declared_profiles () =
  reset (`Assoc [ "native", `Bool true ]);
  let raw account revision caps = `Assoc [
    "meta", `Assoc [ "account", account; "account_context_revision", revision ];
    "pty_capabilities", `List (List.map (fun cap -> `String cap) caps) ] in
  let caps = [ "agent_relaunch_v1"; "agent_relaunch_bound_v1"; "agent_relaunch_pi_v1" ] in
  let revision = `String (String.make 64 'a') in
  List.iter (fun client ->
    Alcotest.(check bool) "registered profile protocol is recognized" true
      (Create.native_switch_available (`String client) (raw (`String "travel") revision caps));
    Alcotest.(check bool) "profile still needs a bound account revision" false
      (Create.native_switch_available (`String client) (raw (`String "travel") `Null caps));
    Alcotest.(check bool) "profile still needs host relaunch capabilities" false
      (Create.native_switch_available (`String client) (raw (`String "travel") revision [])))
    [ Direct_client.name; Runtime_client.name; Receipt_client.name ];
  List.iter (fun client ->
    Alcotest.(check bool) "prepared and receipt profiles refuse an implicit account" false
      (Create.native_switch_available (`String client) (raw `Null revision caps)))
    [ Runtime_client.name; Receipt_client.name ];
  Alcotest.(check bool) "unknown client is not qualified" false
    (Create.native_switch_available (`String "unregistered") (raw (`String "travel") revision caps))

let declared_operator_selection () =
  let cases = Yojson.Safe.from_file "vectors/action_routes.json" |> Yojson.Safe.Util.member "cases" |> Yojson.Safe.Util.to_list in
  let selected = List.find (fun row -> field row "name" = `String "op/ok") cases
    |> rename "claude" Direct_client.name in
  let original_body = field (field selected "args") "body" |> Yojson.Safe.Util.to_string
    |> Yojson.Safe.from_string |> rename "claude" Direct_client.name in
  let run body =
    reset selected;
    Routes.operator_switch { G7b_action_routes.meth = "POST"; query = [];
      headers = [ "Host", "h.test"; "Content-Type", "application/json" ];
      body = Yojson.Safe.to_string body; match_info = [] }
  in
  (match run original_body with
   | Ok reply -> Alcotest.(check int) "registered profile reaches the approved route" 202 reply.status
   | Error error -> Alcotest.fail (G7b_error.message error));
  let change_source f = match original_body with
    | `Assoc members -> `Assoc (List.map (fun (key, value) ->
        key, if key = "source" then f value else value) members)
    | _ -> assert false in
  let extra = change_source (function `Assoc fields -> `Assoc (fields @ [ "extra", `Null ]) | _ -> assert false) in
  let unknown = change_source (function `Assoc fields ->
    `Assoc (List.map (fun (key, value) -> key, if key = "agent" then `String "unregistered" else value) fields)
    | _ -> assert false) in
  List.iter (fun body ->
    let result = run body in
    Alcotest.(check bool) "unknown or expanded selections retain the strict schema" true
      (result = Error (G7b_error.bad_request "Invalid switch selection"));
    Alcotest.(check bool) "invalid selection never contacts the host" false
      (List.exists (fun row -> head row = "host") !trace)) [ extra; unknown ]

let () = Alcotest.run "declared lifecycle protocols" [ "extension", [
  "prepared resume and separate contexts", `Quick, prepared_resume;
  "receipt report and durable acceptance", `Quick, receipt_report;
  "standby activates without endpoint cleanup", `Quick, standby_activation;
  "adoption uses registered activity policy", `Quick, adoption_activity;
  "approved creation uses registered lifecycle policy", `Quick, approved_creation;
  "settings admission uses the registered declaration", `Quick, declared_settings;
  "native profile gates use registered protocols", `Quick, declared_profiles;
  "operator selections retain strict schemas with custom clients", `Quick, declared_operator_selection;
] ]
