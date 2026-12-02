(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


open G7b_error

type json = Yojson.Safe.t

module Revalidated = struct
  type t = { expected : json; entry : json; account : string; revision : json }
end

module type ENV = sig
  type owner

  val with_restore_lock : (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  val with_organisation_lock : (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  val legacy_rebind_offers : unit -> json G7b_error.r
  val parse_expected : json -> (json, string) result G7b_error.r
  val lost_entry : json -> json G7b_error.r
  val offer_mismatch : json -> json -> json G7b_error.r
  val restore_identity : json -> (json * json) G7b_error.r
  val profile_launch_context : account:string -> agent:json -> revision:json -> json G7b_error.r
  val conversation_found_in_root : root:json -> data:string -> pattern:string list -> bool G7b_error.r
  val rebind_offer : Revalidated.t -> [ `Rebound | `Lookup_error ] G7b_error.r
end

let offer_digest entry = Digestif.SHA256.(to_hex (digest_string (G7b_pystr.dumps_sorted_ascii entry)))

let conversation_layout kind sid =
  let sid = G7b_pystr.str sid in
  if kind = "claude" then ("projects", [ "*"; sid ^ ".jsonl" ]) else ("sessions", [ "*"; "*"; "*"; "rollout-*-" ^ sid ^ ".jsonl" ])

let invalid = bad_request "Invalid request"
let not_expected = conflict "The offer is not the expected one"
let keys = function `Assoc l -> List.sort_uniq compare (List.map fst l) | _ -> []

module Make (E : ENV) = struct
  let offers (_ : E.owner) =
    let* offers = E.with_organisation_lock E.legacy_rebind_offers in
    Ok (G7b_body.json ~no_store:true (`Assoc [ ("offers", offers) ]))

  (* [reason == "contested" or resolved["agent"]["session_id"] != expected["resume_id"]] *)
  let moved_by resolved reason expected =
    guard (fun () ->
        Ok
          (G7b_py.eq reason (`String "contested")
          || not
               (G7b_py.eq
                  (G7b_py.item (G7b_py.item resolved "agent") "session_id")
                  (G7b_py.item expected "resume_id"))))

  let identity_moved entry expected =
    let* resolved, reason = E.restore_identity entry in
    moved_by resolved reason expected

  let rebind (_ : E.owner) ~body =
    let* body = G7b_body.json_object body in
    let action = G7b_py.get_or_null body "action" in
    let confirm = G7b_py.eq action (`String "confirm") in
    let wanted =
      List.sort compare
        ([ "account"; "action"; "expected" ] @ if confirm then [ "context_revision"; "offer_digest" ] else [])
    in
    let account = match G7b_py.get_or_null body "account" with `String a when G7b_ids.accounts_id (`String a) -> Some a | _ -> None in
    match account with
    | Some account when (confirm || G7b_py.eq action (`String "preview")) && keys body = wanted -> (
        let* parsed = E.parse_expected (G7b_py.item body "expected") in
        match parsed with
        | Error text -> Error (bad_request text)
        | Ok expected ->
            let* refused =
              guard (fun () ->
                  let kind = G7b_py.item expected "agent_kind" in
                  Ok
                    ((not (G7b_py.eq kind (`String "claude") || G7b_py.eq kind (`String "codex")))
                    || (not (G7b_py.truthy (G7b_py.item expected "resume_id")))
                    || confirm
                       && ((not (G7b_ids.accounts_digest (G7b_py.item body "offer_digest")))
                          || not (G7b_ids.accounts_digest (G7b_py.item body "context_revision")))))
            in
            if refused then Error invalid
            else
              let kind = match G7b_py.item expected "agent_kind" with `String k -> k | _ -> "" in
              E.with_restore_lock @@ fun () ->
              E.with_organisation_lock @@ fun () ->
              let* entry = E.lost_entry (G7b_py.item expected "name") in
              let* unexpected =
                if entry = `Null then Ok true
                else
                  let* refused =
                    guard (fun () ->
                        Ok
                          ((not (G7b_py.truthy (G7b_py.get_or_null entry "account")))
                          || G7b_py.truthy (G7b_py.get_or_null entry "account_context_revision")
                          || G7b_py.truthy (G7b_py.get_or_null entry "restoring")))
                  in
                  if refused then Ok true
                  else
                    (* The offer is compared as a restore resolves it (registry first), not as stored. *)
                    let* resolved, reason = E.restore_identity entry in
                    let* mismatch = E.offer_mismatch resolved expected in
                    if G7b_py.truthy mismatch then Ok true else moved_by resolved reason expected
              in
              if unexpected then Error not_expected
              else
                  let digest = offer_digest entry in
                  if confirm && not (G7b_py.eq (`String digest) (G7b_py.item body "offer_digest")) then
                    Error not_expected
                  else
                    let revision = G7b_py.get_or_null body "context_revision" in
                    let agent = G7b_py.item expected "agent_kind" in
                    let* context = E.profile_launch_context ~account ~agent ~revision in
                    if context = `Null then Error (conflict "Account profile context unknown; resume refused")
                    else
                      let data, pattern = conversation_layout kind (G7b_py.item expected "resume_id") in
                      let* root = guard (fun () -> Ok (G7b_py.item (G7b_py.item context "roots") "config")) in
                      let* found = E.conversation_found_in_root ~root ~data ~pattern in
                      if not found then Error (conflict "Bound account conversation unavailable; restore refused")
                      else
                        let* () =
                          if not confirm then Ok ()
                          else
                            let* _ = E.profile_launch_context ~account ~agent ~revision in
                            let* moved = identity_moved entry expected in
                            if moved then Error not_expected
                            else
                              let* rebound =
                                E.rebind_offer { Revalidated.expected; entry; account; revision }
                              in
                              match rebound with `Rebound -> Ok () | `Lookup_error -> Error not_expected
                        in
                        guard @@ fun () ->
                        Ok
                          (G7b_body.json ~no_store:true
                             (`Assoc
                               [
                                 ("ok", `Bool true); ("action", action); ("expected", expected);
                                 ("previous_account", G7b_py.item entry "account"); ("account", `String account);
                                 ("label", G7b_py.item context "label");
                                 ("config_root", G7b_py.item (G7b_py.item context "roots") "config");
                                 ("context_revision", G7b_py.item context "context_revision");
                                 ("offer_digest", `String digest);
                               ])))
    | Some _ | None -> Error invalid
end
