(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The session-action routes of tests/g7b-session-actions-vectors.test.ts. *)

open Double
module A = G7b_action_routes

let value_outcome o : ((json, string) result, G7b_error.t) result =
  match field o "raise" with
  | `Assoc _ as r when has r "value" -> Ok (Error (match field r "value" with `String m -> m | _ -> ""))
  | _ -> Result.map (fun v -> Ok v) (outcome o)

let opt = function `Null -> None | v -> Some v
let str_opt_list = function Some l -> `List (List.map (fun s -> `String s) l) | None -> `Null

module Env = struct
  include Switch_vectors.Env

  type owner = unit
  type agent = unit
  type claim = json

  let agent_context _ =
    record [ `String "agent_context" ];
    Result.map (fun s -> ((), s)) (outcome (stub "agent_context"))

  let owner_cookie _ =
    record [ `String "owner_cookie" ];
    unit_of (stub "owner_cookie")

  let same_origin r = match A.header r "Origin" with None | Some "" | Some "http://h.test" -> true | Some _ -> false

  let control_status source =
    record [ `String "control_status"; G7b_py.get_or_null source "id" ];
    outcome (stub "control_status")

  let create ~source body ~current_account ~conversation ~switch_binding ~unique_active_switch =
    record
      [
        `String "create"; source; body; str_opt current_account; Option.value conversation ~default:`Null;
        Option.value switch_binding ~default:`Null; `Bool unique_active_switch;
      ];
    value_outcome (stub "create")

  let approve_operator_restart _ = failwith "operator restart is tested through the native front"

  let own id source =
    record [ `String "own"; `String id; source ];
    Result.map opt (outcome (stub "own"))

  let status id =
    record [ `String "status"; `String id ];
    Result.map opt (outcome (stub "status"))

  let existing_decision id ~approve ~claim_nonce =
    record [ `String "existing_decision"; `String id; `Bool approve; `String claim_nonce ];
    Result.map opt (outcome (stub "existing_decision"))

  let decide id ~approve ~claim_nonce ~approved_options ~options_revision :
      ((json, [ `Missing | `Lease_lost | `Conflict | `Invalid ]) result, string) result G7b_error.r =
    record
      [ `String "decide"; `String id; `Bool approve; `String claim_nonce; str_opt_list approved_options; options_revision ];
    (* a recorded [null] is a decision the store did not record: the lease is not held *)
    Result.map (Result.map (function `Null -> Error `Lease_lost | v -> Ok v)) (value_outcome (stub "decide"))

  let claim id ~tab_nonce ~claim_nonce =
    record [ `String "claim"; `String id; `String tab_nonce; str_opt claim_nonce ];
    Result.map (Result.map opt) (value_outcome (stub "claim"))

  let claim_json c = c

  let decide_claimed id c =
    let nonce = match G7b_py.get_or_null c "claim_nonce" with `String s -> s | _ -> "" in
    Result.map (Result.map Result.to_option)
      (decide id ~approve:true ~claim_nonce:nonce ~approved_options:None ~options_revision:`Null)

  let new_token = Relaunch_vectors.Env.new_fence_id
  let launch_options () = ((match field !case "options_revision" with `String s -> s | _ -> ""), stored_options)

  let schedule id =
    record [ `String "schedule"; `String id ];
    ignore (stub "scheduled")

  let run_scheduled id =
    record [ `String "schedule"; `String id ];
    outcome (stub "scheduled")

  let tasks () = match field !case "tasks" with `Assoc l -> l | _ -> []
  let running = function `Bool false -> true | _ -> false
  let task_running id = match List.assoc_opt id (tasks ()) with Some d -> running d | None -> false

  let task_running_hashed h =
    match List.find_opt (fun (k, _) -> Digestif.SHA256.(to_hex (digest_string k)) = h) (tasks ()) with
    | Some (_, d) -> running d
    | None -> false

  let with_recovery_lock f = with_lock "recovery" f

  let read_bounded path =
    record [ `String "read_bounded"; `String path ];
    let o = stub "read_bounded" in
    match field o "raise" with
    | `String "missing" -> Ok (Error `Missing)
    | `String "oserror" -> Ok (Error `Error)
    | _ -> ( match outcome o with Ok (`String t) -> Ok (Ok t) | Ok _ -> Ok (Error `Error) | Error e -> Error e)

  let unlink _ path =
    record [ `String "unlink"; `String path ];
    unit_of (stub "unlink")

  let proc_start pid =
    record [ `String "proc_start"; pid ];
    outcome (stub "proc_start")

  let profiles_list () =
    record [ `String "profile_run"; `String "operator-switch"; `String "profiles.list" ];
    Result.map (function `Assoc _ as p -> Some p | _ -> None) (outcome (stub "profiles"))

  let assert_target_gone evidence =
    record [ `String "target_gone"; `Bool (Option.is_some evidence) ];
    unit_of (stub "target_gone")

  let recover_opencode_checkpoint evidence _ =
    record [ `String "recover_checkpoint"; `Bool (Option.is_some evidence) ];
    unit_of (stub "recover_checkpoint")

  let sleep = Clock.sleep
end

module R = A.Make (Env)

let run c : json =
  reset c;
  let a = field c "args" in
  let pairs = function
    | `List l -> List.filter_map (function `List [ `String k; `String v ] -> Some (k, v) | _ -> None) l
    | _ -> []
  in
  let request =
    {
      A.meth = (match field a "method" with `String m -> m | _ -> "POST");
      query = pairs (field a "query");
      headers =
        ("Host", "h.test")
        :: (match field a "headers" with `Assoc l -> List.filter_map (fun (k, v) -> match v with `String v -> Some (k, v) | _ -> None) l | _ -> []);
      body = (match field a "body" with `String b -> b | _ -> "");
      match_info = [ ("request_id", match field a "request_id" with `String r -> r | _ -> "req-1") ];
    }
  in
  let reply =
    match Relaunch_vectors.s c "fn" with
    | "act_request" -> R.request request
    | "act_decision" -> R.decision () request
    | "act_claim" -> R.claim () request
    | "act_recover" -> R.recover_fence () request
    | "op_switch" -> R.operator_switch request
    | "op_status" -> R.operator_switch_status request
    | other -> Error (G7b_error.Crash other)
  in
  `Assoc [ ("trace", `List (List.rev !trace)); ("reply", G7b_body.reply_json reply) ]
