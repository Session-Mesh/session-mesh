(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Double

let digest = function
  | `String s -> String.length s = 64 && String.for_all (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) s
  | _ -> false

let name_of e = field e "name"

let identity name e =
  record [ `String name; name_of e ];
  match outcome (stub name) with
  | Ok (`List [ entry; reason ]) -> Ok (entry, match reason with `String r -> Some r | _ -> None)
  | Ok _ -> Ok (e, None)
  | Error err -> Error err

module Env = struct
  include Host
  include Clock

  type context = json

  let sessions () =
    record [ `String "sessions" ];
    Result.map
      (fun d -> if G7b_py.truthy d then d else `Assoc [ ("mesh", `List []); ("external", `List []) ])
      (outcome (stub "sessions"))

  let declared_accounts () =
    record [ `String "declared_accounts" ];
    unit_of (stub "declared_accounts")

  let resuming_conversations () =
    match field !case "resuming" with `List l -> List.filter_map (function `String s -> Some s | _ -> None) l | _ -> []

  let lost_entry name =
    record [ `String "lost_entry"; `String name ];
    Result.map (function `Null -> None | e -> Some e) (outcome (stub "lost_entry"))

  let unavailable_pi_profile_offer e =
    let agent = field e "agent" in
    G7b_py.truthy (field e "account")
    && G7b_py.is_dict agent
    && field agent "type" = `String "pi"
    && not (digest (field e "account_context_revision"))

  let restore_identity e = identity "restore_identity" e
  let restore_identity_on_disk e = identity "restore_identity_on_disk" e

  let by_rank names =
    let names = List.map (fun n -> `String n) names in
    record [ `String "by_rank"; `List names ];
    match outcome (stub "by_rank") with
    | Ok (`List l) -> Ok (List.filter_map (function `String s -> Some s | _ -> None) l)
    | Ok _ -> Ok (List.filter_map (function `String s -> Some s | _ -> None) names)
    | Error e -> Error e

  let drop_lost names ~required =
    record [ `String "drop_lost"; `List (List.map (fun n -> `String n) names); `Bool required ];
    unit_of (stub "drop_lost")

  (* the harness's stub: rec("offer_mismatch", (entry.get("agent") or {}).get("session_id")), which raises on an
     entry that is not a dict or an agent that is truthy and not a dict *)
  let offer_mismatch entry _ =
    let conversation =
      match entry with
      | `Assoc _ -> (
          match field entry "agent" with
          | `Assoc _ as a -> Some (field a "session_id")
          | a when not (G7b_py.truthy a) -> Some `Null
          | _ -> None)
      | _ -> None
    in
    match conversation with
    | None -> Error (G7b_error.Crash "AttributeError: get")
    | Some conversation -> (
        record [ `String "offer_mismatch"; conversation ];
        match outcome (stub "offer_mismatch") with
        | Ok (`List l) -> Ok (List.filter_map (function `String s -> Some s | _ -> None) l)
        | Ok _ -> Ok []
        | Error e -> Error e)

  let parse_expected raw =
    match field raw "name" with `String _ when G7b_py.is_dict raw -> Ok raw | _ -> Error "expected: an object"

  let artifact_required _ _ = false
  let artifact_transfer _ _ _ _ = true
  let artifact_remove _ _ = ()
  let begin_restoring ?ordinary_resumed:_ ?ordinary_reason:_ ?artifacts_empty_confirmed:_ name created nonce =
    record [ `String "begin_restoring"; `String name; created; `String nonce ];
    unit_of (stub "begin_restoring")

  let mark_restoring_sent _ _ _ = Ok ()
  let mark_restoring_org _ _ _ _ = Ok ()
  (* Historical route parity vectors predate durable page intents. *)
  let durable_page_resumes () = false
  let pending_watches _ = false
  let organization_untouched _ _ = false

  let bind_restoring name created nonce _target live =
    record [ `String "bind_restoring"; `String name; created; `String nonce; live ];
    unit_of (stub "bind_restoring")

  let clear_restoring name created =
    record [ `String "clear_restoring"; `String name; created ];
    unit_of (stub "clear_restoring")

  let new_nonce = Relaunch_vectors.Env.new_nonce
  let native_profile_mode = Relaunch_vectors.Env.native_profile_mode

  let validate_default_restore ~known_agent ~revision =
    record [ `String "validate_default_restore"; `String known_agent; revision ];
    unit_of (stub "validate_default_restore")

  let default_root_listable ~known_agent =
    record [ `String "default_root_listable"; `String known_agent ];
    match outcome (stub "default_root_listable") with Ok v -> G7b_py.truthy v | Error _ -> false

  let first_interaction e = match field e "first_interaction" with `String s -> s | _ -> "unknown"

  let verified_restore_context ?empty:_ e =
    record [ `String "verified_restore_context"; name_of e ];
    Result.map (function `Null -> None | c -> Some c) (outcome (stub "verified_restore_context"))

  let context_present c = G7b_py.truthy c

  let resume_argv agent _ =
    record [ `String "resume_argv"; field agent "session_id" ];
    match outcome (stub "resume_argv") with
    | Ok (`List l) -> Ok (List.filter_map (function `String s -> Some s | _ -> None) l)
    | Ok _ -> Ok [ G7b_py.to_str (field agent "type"); "--resume"; G7b_py.to_str (field agent "session_id") ]
    | Error e -> Error e

  let new_session ?before_send:_ start = Relaunch_vectors.Env.new_session start

  let transfer_mail _ old_ new_ =
    record [ `String "transfer_mail"; old_; new_ ];
    match raw_outcome (stub "transfer_mail") with
    | `Raise (`String "mail") -> Ok G7b_restore.Mail_error
    | `Raise r -> Error (error_of r)
    | `Ok v -> Ok (G7b_restore.Moved (G7b_py.truthy v))

  let mail_retention_ended _ = G7b_py.truthy (field !case "retention_ended")

  let board_transfer n c n' c' =
    record [ `String "board_transfer"; `String n; c; `String n'; c' ];
    unit_of (stub "board_transfer")

  let board_store_ready n c =
    record [ `String "board_ready"; `String n; c ];
    match raw_outcome (stub "board_ready") with
    | `Raise (`String "board_storage") -> Ok false
    | `Raise r -> Error (error_of r)
    | `Ok _ -> Ok true

  let board_remove n c =
    record [ `String "board_remove"; `String n; c ];
    match raw_outcome (stub "board_remove") with
    | `Raise (`String ("board_storage" | "crash")) -> Ok ()
    | `Raise r -> Error (error_of r)
    | `Ok _ -> Ok ()

  let purge_board n = record [ `String "purge_board"; `String n ]

  let organize_view_folders live =
    record [ `String "organize_view"; live ];
    match outcome (stub "organize_view") with
    | Ok v -> Ok (match field v "folders" with `Null -> `List [] | f -> f)
    | Error e -> Error e

  let organize_apply op live =
    record [ `String "organize_apply"; op; live ];
    match outcome (stub "organize_apply") with
    | Error (Http { status = Bad_request; text; _ }) -> Error (G7b_error.Crash (Option.value text ~default:""))
    | other -> Result.map ignore other

  let with_lock name f = with_lock (match name with `Restore -> "restore" | `Organisation -> "organisation") f
  let log _ = ()
end

module R = G7b_restore.Make (Env)

let run c : json =
  reset c;
  let a = field c "args" in
  let st = G7b_restore.State.create () in
  let one body =
    match Relaunch_vectors.s c "fn" with
    | "restore" -> R.restore st ~body
    | "discard" -> R.discard ~body
    | other -> Error (G7b_error.Crash other)
  in
  let reply =
    match field c "steps" with
    | `List steps ->
        (* several requests on one server: the held offers and recent conversations carry over *)
        `List
          (List.map
             (fun step ->
               (match field step "advance" with `Int n -> clock := !clock +. float_of_int n | `Float f -> clock := !clock +. f | _ -> ());
               G7b_body.reply_json (one (Relaunch_vectors.s step "body")))
             steps)
    | _ -> G7b_body.reply_json (one (body_of a))
  in
  `Assoc [ ("trace", `List (List.rev !trace)); ("reply", reply) ]
