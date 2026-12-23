(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Double

let str_or default = function Ok (`String s) -> Ok s | Ok _ -> Ok default | Error e -> Error e
let ctx_id c = field c "id"

module Env = struct
  include Host

  type context = json

  let client_policy = Client_registry.policy Mesh_clients.registry
  let managed_launch_supported = Client_registry.managed_launch_supported Mesh_clients.registry
  let conversation_id_valid = Client_registry.conversation_id_valid Mesh_clients.registry

  let context_env c = field c "env"
  let context_revision c = match field c "context_revision" with `String s -> s | _ -> ""
  let context_id c = match field c "id" with `String s -> s | _ -> ""
  let context_executable c = match field c "executable" with `String s -> s | _ -> ""
  let context_history_root c = match field (field c "roots") "history" with `String s -> s | _ -> ""
  let same_context a b = G7b_py.eq a b
  let allows_cwd cwd = not (String.length cwd >= 8 && String.sub cwd 0 8 = "/outside")
  let is_home_directory cwd = cwd = "/home/user"

  let validate_default_restore ~known_agent ~revision =
    record [ `String "validate_default_restore"; str_opt known_agent; `String revision ];
    unit_of (stub "validate_default_restore")

  let managed_launch_context r =
    record [ `String "managed_launch_context"; r ];
    outcome (stub "managed_launch_context")

  let profile_launch_context ~account ~known_agent ~revision =
    record [ `String "profile_launch_context"; str_opt account; str_opt known_agent; str_opt revision ];
    Result.map (function `Null -> None | c -> Some c) (outcome (stub "profile_launch_context"))

  let switch_profile_context ~id ~known_agent ~revision =
    record [ `String "switch_profile_context"; `String id; str_opt known_agent; `String revision ];
    outcome (stub "switch_profile_context")

  let account_environment account agent =
    record [ `String "account_environment"; str_opt account; str_opt agent ];
    Result.map (function `Null -> `Assoc [] | e -> e) (outcome (stub "account_environment"))

  let default_launch_context agent =
    record [ `String "default_launch_context"; str_opt agent ];
    match outcome (stub "default_launch_context") with Ok (`Assoc _ as c) -> Some c | _ -> None

  let simple name suffix c =
    record [ `String name; `String c ];
    str_or (c ^ suffix) (outcome (stub name))

  let codex_hook_trust c = simple "codex_hook_trust" "" c

  let pi_runtime context =
    record [ `String "pi_runtime"; (match context with Some c -> ctx_id c | None -> `Null) ];
    Result.map (function `Null -> `String "runtime" | r -> r) (outcome (stub "pi_runtime"))

  let pi_command c runtime dir =
    record [ `String "pi_command"; `String c; runtime; str_opt dir ];
    str_or (c ^ " --pi") (outcome (stub "pi_command"))

  let opencode_command c ~cwd context ~fresh =
    record
      [ `String "opencode_command"; `String c; `String cwd; (match context with Some c -> ctx_id c | None -> `Null);
        `Bool fresh ];
    match outcome (stub "opencode_command") with
    | Ok (`List [ `String c'; n ]) -> Ok (c', match n with `String s -> Some s | _ -> None)
    | Ok _ -> Ok (c ^ " --oc", None)
    | Error e -> Error e

  let gemini_command c = simple "gemini_command" " --gem" c
  let copilot_command c = simple "copilot_command" " --cop" c

  let prepare_vibe c ~cwd =
    record [ `String "prepare_vibe"; `String c; `String cwd ];
    match outcome (stub "prepare_vibe") with
    | Ok v -> Ok (match vibe_of v with Some v -> v | None -> { G7b_launch.vibe_command = c ^ " --vibe"; hooks = None })
    | Error e -> Error e

  let new_nonce = Relaunch_vectors.Env.new_nonce
  let prepare_launch ~known_agent ~command ~cwd context ~fresh =
    let unchanged command : G7b_launch.prepared = { command; notice = None; hooks = None } in
    match known_agent with
    | Some "codex" -> Result.map unchanged (codex_hook_trust command)
    | Some "pi" ->
        Result.bind (pi_runtime context) (fun runtime ->
          Result.map unchanged (pi_command command runtime (Option.map context_history_root context)))
    | Some "opencode" -> Result.map (fun (command, notice) ->
        { (unchanged command) with notice = Some notice }) (opencode_command command ~cwd context ~fresh)
    | Some "gemini" -> Result.map unchanged (gemini_command command)
    | Some "copilot" -> Result.map unchanged (copilot_command command)
    | Some "vibe" -> Result.map (fun (v : G7b_launch.vibe) ->
        { (unchanged v.vibe_command) with hooks = Some { id = v.hooks } }) (prepare_vibe command ~cwd)
    | Some _ | None -> Ok (unchanged command)
  let claude_launch_command = Relaunch_vectors.Env.claude_launch_command
  let activate_launch ~known_agent ~command ~nonce ~cwd ~account_env =
    match known_agent with
    | Some "claude" -> claude_launch_command ~command ~nonce:(`String nonce) ~cwd ~account_env
    | Some _ | None -> Ok command
  let profile_command command c _ = Printf.sprintf "%s [ctx:%s]" command (context_id c)
  let with_account = with_account
  let issue_token name nonce = Printf.sprintf "tok:%s:%s" name nonce
  let mesh_reach_env () = [ ("MESH_PORT", `String "39673") ]

  let claim_identity ~session ~agent ~sid ~evidence ~live =
    record [ `String "claim_identity"; session; `String agent; `String sid; `String evidence; `List live ];
    match outcome (stub "claim_identity") with
    | Ok (`String "active") -> Ok G7b_session.Active
    | Ok (`String "held") -> Ok G7b_session.Held
    | Ok _ -> Ok G7b_session.Other
    | Error e -> Error e

  let forget_identity session =
    record [ `String "forget_identity"; session ];
    unit_of (stub "forget_identity")

  let log _ = ()
end

module K = struct
  let observe_names listed =
    record [ `String "observe_names"; `List listed ];
    unit_of (stub "observe_names")

  let close_conversation name created =
    record [ `String "close_conversation"; `String name; created ];
    unit_of (stub "close_conversation")

  let forget_killed name created =
    record [ `String "forget_killed"; `String name; created ];
    unit_of (stub "forget_killed")

  let organize_apply op live =
    record [ `String "organize_apply"; op; live ];
    match outcome (stub "organize_apply") with
    | Error (Crash m) -> Error (G7b_error.bad_request m)
    | other -> other

  let organize_clean v = match v with `String s -> `String (String.trim s) | _ -> `String ""

  let with_organisation_lock f = with_lock "organisation" f

  let rename_folder old_ new_ =
    record [ `String "rename_folder"; old_; new_ ];
    unit_of (stub "rename_folder")
end

module S = G7b_session.Make (Env)
module Routes = G7b_session.Make_routes (Host) (K)

let start_of a : G7b_launch.start =
  let so k = match field a k with `String s -> Some s | _ -> None in
  let conv =
    match field a "conversation" with `List [ `String x; `String y; `String z ] -> Some (x, y, z) | _ -> None
  in
  {
    (G7b_launch.start ~base:(Relaunch_vectors.s a "base") ~cwd:(Relaunch_vectors.s a "cwd")) with
    command = so "command";
    agent = so "agent";
    known_agent = so "known_agent";
    keep = (match field a "keep" with `Int k -> k | _ -> 32);
    notice = so "notice";
    vibe = vibe_of (field a "vibe");
    exact = G7b_py.truthy (field a "exact");
    nonce = so "nonce";
    conversation = conv;
    account = so "account";
    account_env = (match field a "account_env" with `Null -> None | e -> Some e);
    account_revision = so "account_revision";
    default_context_revision = so "default_context_revision";
    fresh = G7b_py.truthy (field a "fresh");
    standby_phase = phase_of_case ();
  }

let run c : json =
  reset c;
  let a = field c "args" in
  let result =
    match Relaunch_vectors.s c "fn" with
    | "new_session" ->
        let s = start_of a in
        let extra =
          {
            G7b_session.managed_profile = (match field a "managed_profile" with `Null -> None | m -> Some m);
          }
        in
        let r = result_json (Result.map (fun n -> `String n) (S.new_session ~extra s)) in
        `Assoc
          ([ ("trace", `List (List.rev !trace)); ("result", r) ]
          @
          match s.standby_phase with
          | Some p -> [ ("phase", `Bool (G7b_launch.Phase.effect_started p)) ]
          | None -> [])
    | "kill" ->
        let r = Routes.kill ~name:(Relaunch_vectors.s a "name") ~body:(body_of a) in
        `Assoc [ ("trace", `List (List.rev !trace)); ("reply", G7b_body.reply_json r) ]
    | "organize" ->
        let r = Routes.organize ~body:(body_of a) in
        `Assoc [ ("trace", `List (List.rev !trace)); ("reply", G7b_body.reply_json r) ]
    | other -> `String ("unknown fn " ^ other)
  in
  result

let check_created_receipts () =
  let name = "receipt-session" in
  let start = G7b_launch.start ~base:name ~cwd:"/w" in
  let receipt acknowledged created =
    [ ("ok", `Bool true); ("name", `String acknowledged); ("created", created) ]
  in
  let cases =
    [
      ("exact opt-in receipt", true, `Assoc (receipt name (`Float 42.25)), Some (`Float 42.25));
      ("legacy opts out", false, `Assoc (receipt name (`Int 42)), None);
      ("legacy non-object receipt", false, `List [], None);
      ("opt-in old host", true, `Assoc [ ("ok", `Bool true); ("name", `String name) ], None);
      ("opt-in non-object receipt", true, `Int 5, None);
      ("wrong name", true, `Assoc (receipt "replacement" (`Int 42)), None);
      ("duplicate timestamp", true, `Assoc (("created", `Int 43) :: receipt name (`Int 42)), None);
      ("negative timestamp", true, `Assoc (receipt name (`Int (-1))), None);
      ("imprecise timestamp", true, `Assoc (receipt name (`Float 9007199254740992.)), None);
    ]
  in
  List.filter_map
    (fun (label, include_created, reply, expected) ->
      reset (`Assoc [
        ("host", `List [ `Assoc [ ("reply", `List []) ]; `Assoc [ ("reply", reply) ] ]);
      ]);
      let actual = S.new_session_with_identity ~include_created start in
      let flag =
        List.find_map
          (function
            | `List [ `String "host"; request ] when field request "op" = `String "new" ->
                Some (field request "include_created")
            | _ -> None) !trace
      in
      let expected_flag = Some (if include_created then `Bool true else `Null) in
      if actual = Ok (name, expected) && flag = expected_flag then None else Some label)
    cases
