(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The scripted environment of tests/g7b-session-actions-vectors.test.ts. *)

open Double
module W = G7b_switch

let str_list l = `List (List.map (fun s -> `String s) l)
let strings = function `List l -> List.filter_map (function `String s -> Some s | _ -> None) l | _ -> []

let accounts_outcome o : ((json, W.accounts_failure) result, G7b_error.t) result =
  match field o "raise" with
  | `Assoc _ as r when has r "accounts" ->
      Ok
        (Error
           {
             W.message = (match field r "accounts" with `String m -> m | _ -> "");
             code = (match field r "code" with `String c -> Some c | _ -> None);
             candidates = (match field r "candidates" with `List l -> Some l | _ -> None);
           })
  | _ -> Result.map (fun v -> Ok v) (outcome o)

module Env = struct
  include Host

  type context = json

  let context_json c = c

  let with_conversation c v =
    match c with
    | `Assoc l when List.mem_assoc "conversation" l ->
        `Assoc (List.map (fun (k, x) -> if k = "conversation" then (k, v) else (k, x)) l)
    | `Assoc l -> `Assoc (l @ [ ("conversation", v) ])
    | other -> other

  type lease = G7b_launch.Phase.t

  let log _ = ()
  let platform = "linux"
  let native_profile_mode () = G7b_py.truthy (field !case "native")
  let describe listed = `Assoc [ ("mesh", listed); ("external", `List []) ]

  let is_dir p =
    record [ `String "isdir"; `String p ];
    not (String.length p >= 8 && String.sub p 0 8 = "/missing")

  let allows_cwd cwd = not (String.length cwd >= 8 && String.sub cwd 0 8 = "/outside")
  let agent_enabled p = List.mem p [ "claude"; "codex"; "pi"; "opencode" ]

  let stored_options k =
    record [ `String "stored_options"; `String k ];
    Result.map strings (outcome (stub "stored_options"))

  let agent_type k =
    let n = String.length k in
    Ok (if n >= 5 && String.sub k (n - 5) 5 = "-yolo" then String.sub k 0 (n - 5) else k)

  let effective_launch k stored =
    record [ `String "effective_launch"; `String k; str_list stored ];
    match outcome (stub "effective_launch") with
    | Ok (`List _ as l) -> Ok (strings l)
    | Ok _ -> Ok (k :: stored)
    | Error e -> Error e

  let resumable a = List.mem a [ "claude"; "codex"; "opencode" ]
  let settings_available = Client_registry.settings_available Mesh_clients.registry
  let configuration_conversation_required = Client_registry.configuration_conversation_required Mesh_clients.registry
  let profile_policy = Client_registry.profile_policy Mesh_clients.registry
  let profile_policies () = Client_registry.profile_policies Mesh_clients.registry

  let new_uuid () =
    record [ `String "uuid" ];
    "11111111-2222-4333-8444-555555555555"

  let client_policy ~known_agent =
    match Launch_agent.Agent.of_string known_agent with
    | Some agent -> Client_lifecycle.policy agent
    | None -> G7b_launch.default_client_policy

  let choose_session ~known_agent ~new_uuid argv =
    Client_registry.choose_session Mesh_clients.registry ~known_agent ~new_uuid argv

  let new_session = Relaunch_vectors.Env.new_session

  let restart_profile_context ~source:_ ~account ~known_agent =
    record [ `String "restart_profile_context"; str_opt account; `String known_agent; `Bool false ];
    Result.map (function `Null -> None | c -> Some c) (outcome (stub "restart_profile_context"))

  let conversation_found_in_root ~root ~kind ~sid:_ =
    record [ `String "found_in_root"; root; `String (if kind = "claude" then "projects" else "sessions") ];
    Result.map G7b_py.truthy (outcome (stub "found_in_root"))

  let resume_argv ?strict:_ agent _ =
    record [ `String "resume_argv"; G7b_py.get_or_null agent "session_id" ];
    match outcome (stub "resume_argv") with
    | Ok (`List _ as l) -> Ok (strings l)
    | Ok _ ->
        Ok [ G7b_py.to_str (field agent "type"); "--resume"; G7b_py.to_str (field agent "session_id") ]
    | Error e -> Error e

  let settings_process_binding ~source:_ agent =
    record [ `String "settings_process_binding"; G7b_py.get_or_null agent "pid" ];
    outcome (stub "settings_process_binding")

  let settings_program ~mode ~agent ~argv settings =
    record [ `String "settings_program"; `String mode; `String agent; argv; `Assoc settings ];
    outcome (stub "settings_program")

  let conversation_found ~kind ~sid ~account =
    record [ `String "conversation_found"; `String kind; sid; str_opt account ];
    Result.map G7b_py.truthy (outcome (stub "conversation_found"))

  let replace_session ?phase ?switch ?settings_guard ?settings_binding ~old_name ~old_created ~base ~cwd ~command
      ~agent ~known_agent ~account ~source:_ () =
    let sw =
      match (switch : json G7b_relaunch.switch option) with
      | None -> `Null
      | Some (Legacy l) -> `Assoc [ ("target", str_opt l.target) ]
      | Some (Native n) ->
          `Assoc
            [
              ("target", str_opt n.target); ("native", `Bool true); ("source_context", n.source_context);
              ("target_context", n.target_context); ("request_id", `String n.request_id); ("operator", `Bool n.operator);
            ]
    in
    record
      [
        `String "replace_session"; `String old_name; old_created; `String base; `String cwd; `String command;
        str_opt agent; `String known_agent; str_opt account; sw;
        (match settings_binding with Some b -> b | None -> `Null); `Bool (Option.is_some settings_guard);
      ];
    let o = stub "replace_session" in
    (* an exception escaping the replacement (only in test_g7b's own check, never in a Python vector) *)
    if has o "exn" then failwith "replace_session raised";
    let open G7b_error in
    let* () =
      match settings_guard with Some g when G7b_py.truthy (field o "guard") -> g () | Some _ | None -> Ok ()
    in
    let* () =
      if G7b_py.truthy (field o "carry") && known_agent <> "opencode" then
        let* () =
          match switch with
          | Some (Legacy l) -> l.carry ()
          | Some (Native { carry = Carry f; _ }) -> f ()
          | Some (Native { carry = Carry_fenced _; _ }) | None -> Ok ()
        in
        if Option.is_some switch then record [ `String "carried" ];
        Ok ()
      else Ok ()
    in
    (match phase with
    | Some p when G7b_py.truthy (field o "effect") -> G7b_launch.Phase.set_effect_started p true
    | Some _ | None -> ());
    match outcome o with Ok (`String n) -> Ok n | Ok _ -> Ok base | Error e -> Error e

  let forget_live name created =
    record [ `String "forget_killed"; `String name; created ];
    unit_of (stub "forget_killed")

  let confirm_operator_restart ~source:_ ~previous:_ = unit_of (stub "confirm_operator_restart")

  let declared_accounts () =
    record [ `String "declared_accounts" ];
    unit_of (stub "declared_accounts")

  let accounts_projection () = match field !case "projection" with `List l -> l | _ -> []

  let account_label account _ =
    match field (field !case "labels") account with `String l -> l | _ -> account

  let accounts_file_state () = match field !case "accounts_file" with `String s -> s | _ -> "ok"
  let accounts_file = "<conf>/accounts.json"

  let account_environment account agent =
    record [ `String "account_environment"; str_opt account; `String agent ];
    Result.map (function `Null -> `Assoc [] | e -> e) (outcome (stub "account_environment"))

  let switch_profile_context ~account ~kind ~revision ?observed ?source () =
    let bound =
      match (observed, source) with
      | None, None -> []
      | _ ->
          let part key = function Some (`Assoc _ as j) -> field j key | Some j -> j | None -> `Null in
          [ part "pid" observed; part "name" source ]
    in
    record ([ `String "switch_profile_context"; account; `String kind; revision ] @ bound);
    outcome (stub "switch_profile_context")

  let validate_switch_binding b ~source:_ ~from_account:_ ~account:_ =
    record [ `String "switch_binding" ];
    if has (stub "switch_binding") "raise" then None else Some b

  let native_switch_has_conversation ~kind ~sid c =
    record [ `String "has_conversation"; `String kind; sid; G7b_py.get_or_null c "id" ];
    Result.map G7b_py.truthy (outcome (stub "has_conversation"))

  let carry_env _ = [ ("PATH", `String "/bin") ]
  let work_command name = Some ("/bin/" ^ name)

  let helper_snapshot ?max_bytes path =
    record [ `String "helper_snapshot"; str_opt path; (match max_bytes with Some m -> `Int m | None -> `Null) ];
    accounts_outcome (stub "helper_snapshot")

  let accounts_program ?program ?timeout ?env ?request args =
    record
      [
        `String "accounts_program"; str_list args; Option.value program ~default:`Null;
        timeout_json (Option.value timeout ~default:10.); Option.value env ~default:`Null;
        Option.value request ~default:`Null;
      ];
    accounts_outcome (stub "accounts_program")

  let legacy_switch_begin ~item ~raw =
    record [ `String "legacy_begin"; field item "id"; field raw "name" ];
    let open G7b_error in
    let* _ = outcome (stub "legacy_begin") in
    Ok
      (G7b_launch.Phase.make ~check:(fun () ->
           record [ `String "legacy_check" ];
           match outcome (stub "legacy_check") with
           | Ok _ -> Ok ()
           | Error _ -> Error (conflict "Account migration or switch context changed; inspect the session")))

  let legacy_phase p = p

  let legacy_switch_end _ ~completed =
    record [ `String "legacy_end"; `Bool completed ];
    unit_of (stub "legacy_end")

  let profile_environ c _ = `Assoc [ ("ctx", field c "id") ]

  let opencode_profiles_idle roots =
    record [ `String "profiles_idle"; `List roots ];
    Result.map G7b_py.truthy (outcome (stub "profiles_idle"))

  let opencode_resolved environ =
    record [ `String "opencode_resolved"; environ ];
    match outcome (stub "opencode_resolved") with
    | Ok (`List [ a; b ]) -> Ok (a, b)
    | Ok _ -> Error (G7b_error.Crash "unpack")
    | Error e -> Error e

  let opencode_version path _ =
    record [ `String "opencode_version"; path ];
    outcome (stub "opencode_version")

  let with_transfer_storage f = Some (f ("<conf>/opencode-transfer-receipts", "<rt>/source", "<rt>/target"))
  let home = "<home>"
  let work_child_env () = `Assoc [ ("HOME", `String "<home>") ]
  let conf_dir = "<conf>"
end

module M = W.Make (Env)

let tuple3 (a, b, c) = `List [ a; `String b; (match c with Some j -> j | None -> `Null) ]

let run c : json =
  reset c;
  let a = field c "args" in
  let result =
    match Relaunch_vectors.s c "fn" with
    | "execute" -> M.execute (field a "item") ~create_nonce:(Relaunch_vectors.so a "nonce")
    | "switch_request" -> Result.map tuple3 (M.switch_request (field a "source") (field a "body"))
    | "switch_target" -> M.switch_target (field a "name") (Relaunch_vectors.s a "kind")
    | "opencode_carry" ->
        let open G7b_error in
        let* carry = M.prepare_opencode_carry ~item:(field a "item") ~raw:(field a "raw") (field a "sc") (field a "tc") in
        Result.map (fun (r, n) -> `List [ r; n ]) (carry (field a "fence"))
    | other -> Error (G7b_error.Crash other)
  in
  let result =
    match result with
    | Error (G7b_error.Http { cls = Json_refusal; _ } as e) -> (
        match G7b_error.to_json e with `Assoc l -> `Assoc (l @ [ ("json", `Bool true) ]) | j -> j)
    | r -> result_json r
  in
  `Assoc [ ("trace", `List (List.rev !trace)); ("result", result) ]
