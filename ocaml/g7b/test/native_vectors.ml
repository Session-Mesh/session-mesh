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

let native_of args : json G7b_relaunch.switch =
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
      interrupt = false;
      operator = field sw "initiator" = `String "operator";
    }

let run c : json =
  reset c;
  let args = field c "args" in
  let source = field args "source" in
  let s = Relaunch_vectors.s and so = Relaunch_vectors.so in
  let switch = native_of args in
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
  `Assoc [ ("trace", `List (List.rev !trace)); ("result", result_json (Result.map (fun n -> `String n) result)) ]
