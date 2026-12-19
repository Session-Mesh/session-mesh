(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The native account switch (relaunch_in_place and replace_session with a
   native switch), through the scripted environment of Relaunch_vectors. *)

open Double
module R = Relaunch_vectors.R

let native_of ~interrupt args : json G7b_relaunch.switch =
  let sw = field args "switch" in
  let known_agent = Relaunch_vectors.s args "known_agent" in
  let carry : G7b_relaunch.native_carry =
    if known_agent = "opencode" then
      Carry_fenced
        (fun fence ->
          record [ `String "carry"; G7b_relaunch.Fence.to_json fence ];
          match outcome (stub "carry") with
          | Ok (`List [ request; native_id ]) -> Ok (request, native_id)
          | Ok _ -> Ok (`Null, `Null)
          | Error e -> Error e)
    else
      Carry
        (fun () ->
          record [ `String "carry" ];
          unit_of (stub "carry"))
  in
  Native
    {
      target = Relaunch_vectors.so sw "target";
      carry;
      source_context = field sw "source_context";
      target_context = field sw "target_context";
      request_id = Relaunch_vectors.s sw "request_id";
      interrupt;
      operator = field sw "initiator" = `String "operator";
    }

let execute ~interrupt c =
  reset c;
  let args = field c "args" in
  let source = field args "source" in
  let s = Relaunch_vectors.s and so = Relaunch_vectors.so in
  let switch = native_of ~interrupt args in
  let settings_guard = Relaunch_vectors.guard_of args and settings_binding = Relaunch_vectors.jo args "settings_binding" in
  let result =
    match s c "fn" with
    | "replace_session" ->
        R.replace_session ~switch ?settings_guard ?settings_binding ~old_name:(s source "name")
          ~old_created:(field source "created") ~base:(s source "name") ~cwd:(s args "cwd") ~command:(s args "command")
          ~agent:(so args "agent") ~known_agent:(s args "known_agent") ~account:(so args "account") ~source ()
    | _ ->
        R.relaunch_in_place ~switch ?settings_guard ?settings_binding ~source ~cwd:(s args "cwd")
          ~command:(s args "command") ~agent:(so args "agent") ~known_agent:(s args "known_agent")
          ~account:(so args "account") ()
  in
  result

let run c : json =
  let result = execute ~interrupt:false c in
  `Assoc [ ("trace", `List (List.rev !trace)); ("result", result_json (Result.map (fun n -> `String n) result)) ]

(* The approved interrupt is rechecked against an idle foreground under the fence. *)
let check_late_idle cases =
  let find name = List.find (fun c -> field c "name" = `String name) cases in
  let idle = find "native/operator" in
  let with_host host =
    let c = `Assoc (("host", host) :: List.remove_assoc "host" (Yojson.Safe.Util.to_assoc idle)) in
    let result = execute ~interrupt:true c in
    let ops = List.filter_map (function
      | `List [ `String "host"; request ] -> Some (field request "op")
      | _ -> None) (List.rev !trace) in
    if ops <> List.map (fun op -> `String op) ["list_bound"; "switch_input_acquire"; "switch_input_release"]
    then failwith "late interrupt must only list, acquire and release";
    result
  in
  match Yojson.Safe.Util.to_list (field (find "native/operator-busy") "host") with
  | [list; acquire; release] ->
      (match with_host (`List [list; acquire; release]) with
      | Error (G7b_error.Http { cls = Released_stale_interrupt; _ }) -> ()
      | _ -> failwith "expected released stale interrupt");
      let refusal = `Assoc [("reply", `Assoc [("ok", `Bool false)])] in
      (match with_host (`List [list; acquire; refusal]) with
      | Error (G7b_error.Fence_recovery_required _) -> ()
      | _ -> failwith "failed release must retain recovery")
  | _ -> failwith "unexpected host fixture"
