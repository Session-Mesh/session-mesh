(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

module Intent = struct
  type t = { nonce : string; created : json option }
end

module State = struct
  type recent = { recent : unit -> string list; remember : string list -> unit }

  type t = {
    recent : (string, float) Hashtbl.t;
    shared : recent option;
    mutable held : ((string * json) * float) list;
  }

  let create ?recent () = { recent = Hashtbl.create 8; shared = recent; held = [] }
end

type mail = Moved of bool | Mail_error | Forge_watch_error | Both_transfer_errors

module type ENV = sig
  include G7b_host.HOST
  include G7b_host.CLOCK

  type context

  val sessions : unit -> json G7b_error.r
  val declared_accounts : unit -> unit G7b_error.r
  val resuming_conversations : unit -> string list
  val lost_entry : string -> json option G7b_error.r
  val unavailable_pi_profile_offer : json -> bool
  val restore_identity : json -> (json * string option) G7b_error.r
  val restore_identity_on_disk : json -> (json * string option) G7b_error.r
  val by_rank : string list -> string list G7b_error.r
  val drop_lost : string list -> required:bool -> unit G7b_error.r
  val offer_mismatch : json -> json -> string list G7b_error.r
  val parse_expected : json -> (json, string) result
  val begin_restoring : ?ordinary_resumed:bool -> ?ordinary_reason:string -> ?artifacts_empty_confirmed:bool -> string -> json -> string -> unit G7b_error.r
  val mark_restoring_sent : string -> json -> string -> unit G7b_error.r
  val mark_restoring_org : string -> json -> string -> string -> unit G7b_error.r
  val durable_page_resumes : unit -> bool
  val artifact_required : string -> json -> bool
  val pending_watches : json -> bool
  val organization_untouched : string -> json -> bool
  val artifact_transfer : string -> json -> string -> json -> bool
  val artifact_remove : string -> json -> unit
  val bind_restoring : string -> json -> string -> string -> json -> unit G7b_error.r
  val clear_restoring : string -> json -> unit G7b_error.r
  val new_nonce : unit -> string
  val native_profile_mode : unit -> bool
  val validate_default_restore : known_agent:string -> revision:json -> unit G7b_error.r
  val default_root_listable : known_agent:string -> bool
  val verified_restore_context : ?empty:bool -> json -> context option G7b_error.r
  val first_interaction : json -> string
  val context_present : context -> bool
  val resume_argv : json -> context option -> string list G7b_error.r
  val new_session : ?before_send:(unit -> unit G7b_error.r) -> G7b_launch.start -> string G7b_error.r
  val transfer_mail : json -> json -> json -> mail G7b_error.r
  val mail_retention_ended : json -> bool
  val board_transfer : string -> json -> string -> json -> unit G7b_error.r
  val board_store_ready : string -> json -> bool G7b_error.r
  val board_remove : string -> json -> unit G7b_error.r
  val purge_board : string -> unit
  val organize_view_folders : json -> json G7b_error.r
  val organize_apply : json -> json -> unit G7b_error.r
  val with_lock : [ `Restore | `Organisation ] -> (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  val log : string -> unit
end

let restore_max = 50

let names_of body =
  let refused = bad_request (Printf.sprintf "names: a list of at most %d session names" restore_max) in
  match G7b_py.get_or_null body "names" with
  | `List names when List.length names <= restore_max ->
      let strings =
        List.filter_map (function `String n when G7b_body.valid_name n -> Some n | _ -> None) names
      in
      if List.length strings <> List.length names then Error refused
      else
        Ok (List.rev (List.fold_left (fun acc n -> if List.mem n acc then acc else n :: acc) [] strings))
  | _ -> Error refused

let intent_write_failure =
  "Nothing was created (the restore intent could not be recorded): repeat the same request; if it \
                     answers restore-interrupted, discard the offer"

let not_relaunched =
  [
    ("unknown", ("Unknown conversation ID: restarted as a plain shell", "its conversation ID is unknown"));
    ( "contested",
      ( "Conversation claimed by another session: restarted as a plain shell",
        "its conversation is claimed by another session (contested)" ) );
    ("not found", ("Conversation not found: restarted as a plain shell", "its conversation no longer exists"));
  ]

let agent_type agent = match G7b_py.get_or_null agent "type" with `String t -> t | v -> G7b_py.to_str v

let not_relaunched_line agent reason =
  match reason with
  | Some r when G7b_py.truthy agent && List.mem_assoc r not_relaunched ->
      Some
        (G7b_py.shlex_join
           [
             "printf"; "%s\\n";
             Printf.sprintf "Session Mesh: %s not relaunched: %s" (agent_type agent)
               (snd (List.assoc r not_relaunched));
           ])
  | Some _ | None -> None

let pi_profile_unavailable =
  "Pi requires a bound native account profile; the session or recovery offer was not changed"

let restoring_refusal = "An exact restore is in progress for this offer: repeat the exact request, or discard the offer"

let offer_held_refusal =
  "A restore of this offer was sent a moment ago and its outcome is unknown: the session may still appear. Wait \
   a little, then look at the sessions again"

let agent_mail_presets = [ "claude"; "codex"; "pi"; "opencode"; "gemini"; "agy"; "copilot"; "vibe" ]
let recent_seconds = 120.

let artifact_transfer_unverified =
  "Artifact transfer completion unverified. Repeat the restore to finish this session."

let result code phase error more : json =
  `Assoc
    ([ ("ok", `Bool false); ("code", `String code); ("phase", `String phase); ("error", `String error) ] @ more)

let fail_json error : json = `Assoc [ ("ok", `Bool false); ("error", `String error) ]

let board_store_refusal =
  "Whiteboard storage unavailable: nothing was restored and the offer is kept. Try again once the whiteboard storage \
   works"

module Make (E : ENV) = struct
  let ( .%{} ) j k = G7b_py.item j k
  let get j k = G7b_py.get_or_null j k

  (* ---- the conversations and offers held in this process ---- *)

  let recent_conversations (st : State.t) =
    match st.shared with
    | Some shared -> shared.recent ()
    | None ->
    let now = E.monotonic () in
    let stale = Hashtbl.fold (fun sid at acc -> if now -. at > recent_seconds then sid :: acc else acc) st.recent [] in
    List.iter (Hashtbl.remove st.recent) stale;
    Hashtbl.fold (fun sid _ acc -> sid :: acc) st.recent []

  let remember_conversations (st : State.t) sids =
    match st.shared with
    | Some shared -> shared.remember sids
    | None ->
    let now = E.monotonic () in
    List.iter (fun sid -> Hashtbl.replace st.recent sid now) sids

  let same_key (n, c) (n', c') = n = n' && G7b_py.eq c c'

  let hold_offer (st : State.t) name created =
    let now = E.monotonic () in
    st.held <- ((name, created), now) :: List.filter (fun (k, _) -> not (same_key k (name, created))) st.held

  let offer_held (st : State.t) name created =
    let now = E.monotonic () in
    st.held <- List.filter (fun (_, at) -> not (now -. at > recent_seconds)) st.held;
    List.exists (fun (k, _) -> same_key k (name, created)) st.held

  let running_conversations data =
    guard @@ fun () ->
    let agents =
      List.map (fun s -> G7b_py.get_or_null s "agent")
        (G7b_py.list_items data.%{"mesh"} @ G7b_py.list_items data.%{"external"})
    in
    Ok
      (List.filter_map
         (fun a ->
           if G7b_py.truthy a then match get a "session_id" with `String s when s <> "" -> Some s | _ -> None
           else None)
         agents)

  (* ---- what follows a creation ---- *)

  (* [restore_organisation]: a ValueError or an OSError of the organisation is
     reported by the caller; a failure of the host listing (an HTTP error, a
     TypeError) propagates. *)
  let restore_organisation ?expected_created ?before_apply new_ org =
    let propagate r = Result.map_error (fun e -> `Propagate e) r in
    let organisation r = Result.map_error (fun e -> `Organisation e) r in
    let ( let+ ) = Result.bind in
    let+ live = propagate (E.host (G7b_host.op "list" [])) in
    let+ label, wanted, rank = propagate (guard (fun () -> Ok (org.%{"label"}, org.%{"folder"}, org.%{"rank"}))) in
    let expected = match expected_created with Some created -> [ ("expected_created", created) ] | None -> [] in
    let ops = if G7b_py.truthy label then [ `Assoc ([ ("op", `String "rename"); ("id", `String new_); ("label", label) ] @ expected) ] else [] in
    let+ folders = organisation (E.organize_view_folders live) in
    let folder =
      match folders with
      | `List l when List.exists (G7b_py.eq wanted) l -> wanted
      | `Assoc l when List.exists (fun (k, _) -> G7b_py.eq wanted (`String k)) l -> wanted
      | _ -> `Null
    in
    let ops =
      if G7b_py.truthy folder || rank <> `Null then
        ops @ [ `Assoc ([ ("op", `String "move"); ("id", `String new_); ("folder", folder) ] @ expected) ]
      else ops
    in
    let+ () = match ops, before_apply with
      | _ :: _, Some prepare -> organisation (prepare ())
      | [], Some _ | _, None -> Ok () in
    List.fold_left (fun acc op -> let+ () = acc in organisation (E.organize_apply op live)) (Ok ()) ops

  let organisation_caught = function
    | Ok () -> Ok true
    | Error (`Organisation (Crash _ | Os_error _)) -> Ok false
    | Error (`Organisation e | `Propagate e) -> Error e

  let transfer_mail ?expected_nonce ?(ordinary_resumed = false) ?notes entry new_ listed =
    guard @@ fun () ->
    let agent = entry.%{"agent"} in
    if
      not
        (G7b_py.truthy agent
        && (ordinary_resumed || G7b_py.truthy agent.%{"session_id"})
        && List.exists (G7b_py.eq agent.%{"type"}) (List.map (fun s -> `String s) agent_mail_presets))
    then Ok None
    else
      let found = List.filter (fun s -> G7b_py.eq (get s "name") (`String new_)) listed in
      let meta = match found with [ s ] -> get s "meta" | _ -> `Null in
      let exact =
        G7b_py.is_dict meta
        && G7b_py.eq (get meta "known_agent") agent.%{"type"}
        && (match found with [ s ] -> not (G7b_py.eq (get s "created") entry.%{"created"}) | _ -> false)
        && match expected_nonce with Some n -> G7b_py.eq (get meta "nonce") (`String n) | None -> true
      in
      if not exact then
        Ok
          (Some
             "agent mail not transferred (kept for the old identity): the restored session is not exactly the offered one")
      else
        let s = List.hd found in
        let side id created = `Assoc [ ("id", id); ("created", created); ("agent", agent.%{"type"}) ] in
        let* moved =
          E.transfer_mail entry
            (side entry.%{"name"} entry.%{"created"})
            (side (`String new_) (get s "created"))
        in
        match moved with
        | Both_transfer_errors ->
            E.log "restore: forge watches and agent mail not transferred";
            Ok (Some "forge watches and agent mail not transferred (kept for the old identity)")
        | Forge_watch_error ->
            E.log "restore: forge watches not transferred";
            Ok (Some "forge watches not transferred (kept for the old identity)")
        | Mail_error ->
            E.log "restore: agent mail not transferred";
            Ok (Some "agent mail not transferred (kept for the old identity)")
        | Moved moved ->
            (match notes with
            | Some notes when (not moved) && E.mail_retention_ended entry ->
                notes :=
                  !notes
                  @ [ "mail expired: agent mail is kept 24 hours after the loss; none was found for this session" ]
            | Some _ | None -> ());
            Ok None

  let restore_org_once name entry new_ created nonce ~initial =
    let state = if initial then "pending" else
        match get (get entry "restoring") "ordinary_org_state" with `String s -> s | _ -> "pending" in
    match state with
    | "done" -> Ok true
    | "pending" when initial || E.organization_untouched new_ created ->
        let before_apply () = E.mark_restoring_org name entry.%{"created"} nonce "attempted" in
        let* restored = organisation_caught (restore_organisation ~expected_created:created ~before_apply new_ entry.%{"org"}) in
        if not restored then Ok false
        else (match E.mark_restoring_org name entry.%{"created"} nonce "done" with
          | Ok () -> Ok true | Error Cancelled -> Error Cancelled | Error _ -> Ok false)
    | _ -> Ok false

  let settle_restored name new_ entry recreated warnings ~offer_done ~org_restored =
    let* () = guard (fun () -> E.board_transfer name entry.%{"created"} new_ recreated.%{"created"}) in
    if new_ <> name then warnings := !warnings @ [ "restored under another name: " ^ new_ ];
    E.purge_board name;
    if new_ <> name then E.purge_board new_;
    let* () = if offer_done && Option.is_none org_restored then E.drop_lost [ name ] ~required:false else Ok () in
    let* restored = match org_restored with
      | None -> organisation_caught (restore_organisation new_ entry.%{"org"})
      | Some restored -> Ok restored in
    if not restored then (
      E.log "restore: organisation not restored";
      warnings := !warnings @ [ "organisation not restored" ]);
    let* () = if offer_done && Option.is_some org_restored then E.drop_lost [ name ] ~required:false else Ok () in
    Ok ()

  (* ---- the page path ---- *)

  let account_revision entry ~context ~resumable =
    match context with
    | Some c when E.context_present c -> (
        match get entry "account_context_revision" with `String r -> Some r | _ -> None)
    | Some _ | None -> if resumable && G7b_py.truthy (get entry "account") then Some "legacy" else None

  let str_opt = function `String s -> Some s | _ -> None
  let marker_field entry key = match get entry "restoring" with
    | `Assoc _ as marker -> get marker key | _ -> `Null

  let validate_page_fallback ~offered entry reason =
    let agent = entry.%{"agent"} in
    let resumable = G7b_py.truthy agent && G7b_py.truthy agent.%{"session_id"} in
      let* () =
        if (not resumable) && G7b_py.truthy agent && (not (G7b_py.truthy (get entry "account")))
           && get entry "default_context_revision" <> `Null
        then E.validate_default_restore ~known_agent:(agent_type agent) ~revision:(get entry "default_context_revision")
        else Ok ()
      in
      let* () =
        if G7b_py.truthy agent && (not resumable) && G7b_py.truthy (get entry "account_context_revision")
        then Error (conflict "Bound account conversation unavailable; restore refused")
        else Ok ()
      in
      let* () =
        (* A default conversation restarts as a shell only when it is known gone: its transcript missing
           from a root the server can list. An unknown or contested id, or an unreadable root, keeps the offer. *)
        if G7b_py.truthy agent && (not resumable) && G7b_py.truthy (get entry "default_context_revision")
           && not (reason = Some "not found" && E.default_root_listable ~known_agent:(agent_type agent))
        then Error (conflict "Bound account conversation unavailable; restore refused")
        else Ok ()
      in
      let* () =
        if G7b_py.truthy agent && (not resumable) && G7b_py.truthy (get entry "account") && E.native_profile_mode ()
        then Error (conflict "Account profile context unknown; resume refused")
        else Ok ()
      in
      let* () =
        if not resumable && G7b_py.truthy (get offered "agent") && E.pending_watches offered then
          Error (conflict "The conversation cannot be resumed and may have forge watches. The restore offer and watches are kept; restore the conversation or discard the offer. You can open a separate shell.")
        else Ok () in
      Ok ()

  let recovery_binding ~mode entry =
    `Assoc ([ ("mode", `String mode); ("account", get entry "account");
             ("revision", if get entry "account" = `Null then get entry "default_context_revision"
                           else get entry "account_context_revision");
             ("nonce", get entry "first_interaction_nonce") ]
            @ if mode = "finish" then [ ("intent", marker_field entry "nonce") ] else [])

  let missing_history entry h =
    G7b_py.is_dict (get entry "agent") && get (get entry "agent") "type" = `String "claude"
    && G7b_py.truthy (get (get entry "agent") "session_id")
    && text_of h = "Bound account conversation unavailable; restore refused"

  let history_expected entry =
    `Assoc [ ("name", get entry "name"); ("created", get entry "created");
             ("cwd", get entry "cwd"); ("agent_kind", `String "claude");
             ("resume_id", get (get entry "agent") "session_id") ]

  let bound_claude entry =
    let agent = get entry "agent" in
    G7b_py.is_dict agent && get agent "type" = `String "claude"
    && (G7b_py.truthy (get entry "account_context_revision")
        || G7b_py.truthy (get entry "default_context_revision"))

  let history_refusal entry =
    let evidence = E.first_interaction entry in
    let* empty = if evidence = "empty" then
        (match E.verified_restore_context ~empty:true entry with
         | Ok _ -> Ok true | Error Cancelled -> Error Cancelled | Error _ -> Ok false)
      else Ok false in
    Ok (result "history-unavailable" "not-started" "Claude conversation history unavailable"
          ([ ("first_interaction", `String (if empty then "empty" else if evidence = "interacted" then evidence else "unknown"));
             ("expected", history_expected entry); ("recovery", recovery_binding ~mode:"history" entry) ]))

  let create_restored st running name entry reason nonce =
    let agent = entry.%{"agent"} in
    let resumable = G7b_py.truthy agent && G7b_py.truthy agent.%{"session_id"} in
    let attempt =
      let* context = if resumable then E.verified_restore_context entry else Ok None in
      let* command =
        if resumable then Result.map (fun argv -> Some (G7b_py.shlex_join argv)) (E.resume_argv agent context)
        else Ok (not_relaunched_line agent reason)
      in
      let kind = if resumable then Some (agent_type agent) else None in
      let* ready = E.board_store_ready name entry.%{"created"} in
      if not ready then Ok None
      else
      let before_send = Option.map (fun n () -> E.mark_restoring_sent name entry.%{"created"} n) nonce in
      Result.map Option.some @@ E.new_session ?before_send
        {
          (G7b_launch.start ~base:name ~cwd:(G7b_py.to_str entry.%{"cwd"})) with
          command;
          agent = kind;
          known_agent = kind;
          keep = 48;
          nonce;
          conversation =
            (if resumable then Some (agent_type agent, G7b_py.to_str agent.%{"session_id"}, "launch:restore") else None);
          account = (if resumable then str_opt (get entry "account") else None);
          default_context_revision = (if resumable then str_opt (get entry "default_context_revision") else None);
          account_revision = account_revision entry ~context ~resumable;
        }
    in
    let sid () = G7b_py.to_str agent.%{"session_id"} in
    match attempt with
    | Error (Http ({ status = Bad_request | Conflict | Forbidden; _ } as h))
    | Error (Http ({ cls = Gemini_settings_refused; _ } as h)) ->
        if missing_history entry h then Result.map (fun r -> Error r) (history_refusal entry)
        else Ok (Error (fail_json (text_of h)))
    | Error ((Http { cls = Creation_uncertain; _ } | Cancelled) as e) ->
        hold_offer st name entry.%{"created"};
        if resumable then running := sid () :: !running;
        Error e
    | Error e -> Error e
    | Ok None -> Ok (Error (fail_json board_store_refusal))
    | Ok (Some new_) ->
        if resumable then running := sid () :: !running;
        Ok (Ok new_)

  let complete_restored ?(launched = false) ~artifacts_required name entry new_ ~resumable reason intent =
    let* listed = E.list () in
    let recreated =
      match intent with
      | None -> List.find_opt (fun s -> G7b_py.eq (get s "name") (`String new_)) listed
      | Some (nonce, bound) ->
          match List.filter (fun row -> G7b_py.eq (get (G7b_py.meta row) "nonce") (`String nonce)) listed with
          | [ row ] when
              G7b_py.finite_number (get row "created")
              && not (G7b_py.eq (get row "created") entry.%{"created"})
              && (bound = `Null || G7b_py.eq (get row "created") bound)
              && (not resumable || get (G7b_py.meta row) "known_agent" = get (get entry "agent") "type")
              && (match get row "name" with
                  | `String found -> G7b_body.valid_name found
                      && (not launched || found = new_)
                      && (match marker_field entry "target_name" with
                          | `Null -> true | `String target -> found = target | _ -> false)
                      && List.length (List.filter (fun r -> get r "name" = `String found) listed) = 1
                  | _ -> false) -> Some row
          | _ -> None
    in
    match recreated with
    | None -> Error (unavailable "ptyhost did not confirm the restored session")
    | Some recreated ->
        let new_ = G7b_py.to_str recreated.%{"name"} in
        let warnings = ref [] in
        let created = recreated.%{"created"} in
        let expected_nonce = Option.map fst intent in
        let* bound =
          match intent with
          | Some (nonce, bound) when bound = `Null || marker_field entry "target_name" = `Null -> (
              match E.bind_restoring name entry.%{"created"} nonce new_ created with
              | Error Cancelled -> Error Cancelled
              | Error _ -> Ok false
              | Ok () -> Ok true)
          | _ -> Ok true
        in
        let* mail_warning =
          if resumable && bound then transfer_mail ?expected_nonce ~ordinary_resumed:(Option.is_some intent) ~notes:warnings entry new_ listed
          else Ok None
        in
        let* org_restored = match intent with
          | Some (nonce, _) when bound ->
              Result.map Option.some (restore_org_once name entry new_ created nonce ~initial:launched)
          | Some _ -> Ok (Some false)
          | None -> Ok None in
        let transferred =
          bound && (not artifacts_required || E.artifact_transfer name entry.%{"created"} new_ created)
        in
        if not transferred then
          Ok (result "completion-failed" "created"
                artifact_transfer_unverified
                ([ ("id", `String new_); ("created", created) ] @
                 match mail_warning with Some warning -> [ ("warnings", `List [ `String warning ]) ] | None -> []))
        else (
          (match mail_warning with Some w -> warnings := w :: !warnings | None -> ());
          let* () = settle_restored name new_ entry recreated warnings ~offer_done:(Option.is_none mail_warning) ~org_restored in
          let agent = entry.%{"agent"} in
          Ok
            (`Assoc
              ([ ("ok", `Bool true); ("id", `String new_); ("resumed", `Bool resumable) ]
              @ (if !warnings <> [] then [ ("warnings", `List (List.map (fun w -> `String w) !warnings)) ] else [])
              @
              if G7b_py.truthy agent && not resumable then
                let r = match reason with Some r when List.mem_assoc r not_relaunched -> r | _ -> "unknown" in
                [ ("note", `String (fst (List.assoc r not_relaunched))) ]
              else [])))

  let withdraw_intent name entry =
    match E.clear_restoring name entry.%{"created"} with
    | Ok () -> Ok ()
    | Error (Os_error _) ->
        E.log "restore: intent kept";
        Ok ()
    | Error e -> Error e

  let restore_one st running name =
    E.with_lock `Organisation @@ fun () ->
    let* entry = E.lost_entry name in
    match entry with
    | None -> Ok (fail_json "Not found, already restored or folder gone")
    | Some entry -> (
        guard @@ fun () ->
        let* entry = match get entry "restoring" with
          | `Assoc _ as marker when get marker "ordinary_prepared" = `Bool true
              && get marker "ordinary_resumed" <> `Null && get marker "created" = `Null ->
              let* () = E.clear_restoring name entry.%{"created"} in
              (match entry with `Assoc fields -> Ok (`Assoc (List.remove_assoc "restoring" fields)) | _ -> Ok entry)
          | _ -> Ok entry
        in
        let marker = G7b_py.get entry "restoring" in
        if E.unavailable_pi_profile_offer entry then Ok (fail_json pi_profile_unavailable)
        else if Option.is_some marker then (
          match marker with
          | Some (`Assoc _ as marker) -> (
              match get marker "ordinary_resumed", get marker "nonce" with
              | `Bool resumable, `String nonce ->
                  let artifacts_required = get marker "artifacts_empty_confirmed" <> `Bool true in
                  complete_restored ~artifacts_required name entry name ~resumable
                    (str_opt (get marker "ordinary_reason")) (Some (nonce, get marker "created"))
              | `Null, `String _ when bound_claude entry ->
                  let* resolved, _ = E.restore_identity entry in
                  if G7b_py.truthy (get (get resolved "agent") "session_id") then
                    Ok (result "recovery-interrupted" "uncertain"
                          "Claude recovery interrupted; complete the recorded restore"
                          [("expected", history_expected resolved); ("recovery", recovery_binding ~mode:"finish" resolved)])
                  else Ok (fail_json restoring_refusal)
              | _ -> Ok (fail_json restoring_refusal))
          | Some _ | None -> Ok (fail_json restoring_refusal))
        else if offer_held st name entry.%{"created"} then Ok (fail_json offer_held_refusal)
        else
          let offered = entry in
          let* entry, reason = E.restore_identity_on_disk entry in
          let agent = entry.%{"agent"} in
          let resumable = G7b_py.truthy agent && G7b_py.truthy agent.%{"session_id"} in
          if resumable && List.mem (G7b_py.to_str agent.%{"session_id"}) !running then
            let refusal = fail_json "This conversation is already running (another session): nothing was restarted" in
            if agent_type agent = "claude"
               && (G7b_py.truthy (get entry "account_context_revision")
                   || G7b_py.truthy (get entry "default_context_revision")) then
              (match E.verified_restore_context entry with
               | Error (Http h) when missing_history entry h -> history_refusal entry
               | Error Cancelled -> Error Cancelled
               | _ -> Ok refusal)
            else Ok refusal
          else
            let* refusal = match validate_page_fallback ~offered entry reason with
              | Ok () -> Ok None
              | Error (Http ({ status = Bad_request | Conflict | Forbidden; _ } as h))
              | Error (Http ({ cls = Gemini_settings_refused; _ } as h)) -> Ok (Some (fail_json (text_of h)))
              | Error e -> Error e in
            match refusal with
            | Some refusal -> Ok refusal
            | None ->
            let artifacts_required = E.artifact_required name entry.%{"created"} in
            let nonce =
              if (resumable && E.durable_page_resumes ()) || artifacts_required then Some (E.new_nonce ())
              else None
            in
            let marked = match nonce with
              | None -> Ok ()
              | Some nonce ->
                  E.begin_restoring ~ordinary_resumed:resumable ?ordinary_reason:reason
                    ~artifacts_empty_confirmed:(not artifacts_required) name entry.%{"created"} nonce
            in
            match marked with
            | Error (Os_error _) ->
                E.log "restore: intent not recorded";
                let* () = withdraw_intent name entry in
                Ok (fail_json intent_write_failure)
            | Error e -> Error e
            | Ok () ->
                let created = create_restored st running name entry reason nonce in
                let* created =
                  match created, nonce with
                  | Error (Http { cls = Creation_uncertain; _ }), Some _ -> created
                  | Error (Http { cls = Host_not_reached; _ }), Some _ ->
                      let* () = withdraw_intent name entry in
                      created
                  | Error (Http { status = Service_unavailable; _ }), Some _ ->
                      let* () = withdraw_intent name entry in
                      created
                  | _ -> created
                in
                match created with
                | Error refusal ->
                    let* () = if Option.is_some nonce then E.clear_restoring name entry.%{"created"} else Ok () in
                    Ok refusal
                | Ok new_ -> (
                    (* the session exists and the offer is not settled: held whatever the failure *)
                    match guard (fun () -> complete_restored ~launched:true ~artifacts_required name entry new_ ~resumable reason
                        (Option.map (fun n -> (n, `Null)) nonce)) with
                    | Ok r -> Ok r
                    | Error e ->
                        hold_offer st name entry.%{"created"};
                        Error e))

  (* ---- the guarded path ---- *)

  let expected_body body =
    match body with
    | `Assoc l
      when List.sort_uniq compare (List.map fst l) = [ "expected"; "names" ]
        || List.sort_uniq compare (List.map fst l) = [ "expected"; "names"; "recovery" ] -> (
        match E.parse_expected (G7b_py.item body "expected") with
        | Error m -> Error (bad_request m)
        | Ok expected ->
            if G7b_py.eq (G7b_py.item body "names") (`List [ G7b_py.item expected "name" ]) then Ok expected
            else Error (bad_request "names: exactly [expected.name]"))
    | _ -> Error (bad_request "a guarded restore is exactly {names: [name], expected: {...}}")

  let precheck_exact ~empty st name entry running =
    let agent = entry.%{"agent"} in
    let sid = if G7b_py.truthy agent then agent.%{"session_id"} else `Null in
    if G7b_py.truthy agent && not (G7b_py.truthy sid) then
      Ok
        (Some
           (result "not-resumable" "not-started"
              "An agent without a conversation id is not restored as a plain shell by a guarded restore" []))
    else
      let* refused =
        if G7b_py.truthy sid
           && (G7b_py.truthy (get entry "account_context_revision") || G7b_py.truthy (get entry "default_context_revision"))
        then
          match E.verified_restore_context ~empty entry with
          | Ok _ -> Ok None
          | Error (Http h) when not empty && missing_history entry h -> Result.map Option.some (history_refusal entry)
          | Error (Http ({ status = Bad_request | Conflict | Forbidden | Service_unavailable; _ } as h)) ->
              Ok (Some (result "launch-refused" "not-started" (text_of h) [ ("status", `Int (code h.status)) ]))
          | Error e -> Error e
        else Ok None
      in
      match refused with
      | Some r -> Ok (Some r)
      | None ->
          let sid_s = G7b_py.to_str sid in
          if G7b_py.truthy sid
             && (List.mem sid_s running || List.mem sid_s (recent_conversations st)
                || List.mem sid_s (E.resuming_conversations ()))
          then
            Ok
              (Some (result "conversation-running" "not-started" "This conversation is already running: nothing was restarted" []))
          else if offer_held st name entry.%{"created"} then
            Ok (Some (result "target-occupied" "not-started" G7b_launch.name_taken []))
          else
            let* listed = E.list () in
            if List.exists (fun s -> G7b_py.eq (get s "name") (`String name)) listed then
              Ok (Some (result "target-occupied" "not-started" G7b_launch.name_taken []))
            else Ok None

  let create_exact ~empty name entry (intent : Intent.t) =
    let agent = entry.%{"agent"} in
    let resumable = G7b_py.truthy agent && G7b_py.truthy agent.%{"session_id"} in
    let attempt =
      let* context = if resumable then E.verified_restore_context ~empty entry else Ok None in
      let* command =
        if resumable then
          let* argv = E.resume_argv agent context in
          if empty then
            match argv with
            | program :: "--resume" :: sid :: rest when sid = G7b_py.to_str agent.%{"session_id"} ->
                Ok (Some (G7b_py.shlex_join (program :: "--session-id" :: sid :: rest)))
            | _ -> Error (conflict "Empty resume refused; launch command unavailable")
          else Ok (Some (G7b_py.shlex_join argv))
        else Ok None
      in
      let kind = if resumable then Some (agent_type agent) else None in
      let before_send = if empty then Some (fun () ->
          Result.map ignore (E.verified_restore_context ~empty:true entry)) else None in
      E.new_session ?before_send
        {
          (G7b_launch.start ~base:name ~cwd:(G7b_py.to_str entry.%{"cwd"})) with
          command;
          agent = kind;
          known_agent = kind;
          keep = 48;
          exact = true;
          nonce = Some intent.nonce;
          conversation =
            (if resumable then Some (agent_type agent, G7b_py.to_str agent.%{"session_id"}, (if empty then "launch:empty_restore" else "launch:restore")) else None);
          account = (if resumable then str_opt (get entry "account") else None);
          default_context_revision = (if resumable then str_opt (get entry "default_context_revision") else None);
          account_revision = account_revision entry ~context ~resumable;
        }
    in
    match attempt with
    | Ok _ -> Ok None
    | Error (Http { cls = Creation_uncertain; _ } as e) -> Error e
    | Error (Http ({ status = Bad_request | Conflict | Forbidden | Service_unavailable; _ } as h)) ->
        let text = text_of h in
        if text = G7b_launch.name_taken then Ok (Some (result "target-occupied" "not-started" text []))
        else Ok (Some (result "launch-refused" "not-started" text [ ("status", `Int (code h.status)) ]))
    | Error e -> Error e

  let start_exact ~empty ~artifacts_required st name entry running =
    let* refusal = precheck_exact ~empty st name entry running in
    match refusal with
    | Some r -> Ok (Error r)
    | None -> (
        let nonce = E.new_nonce () in
        match E.begin_restoring ~artifacts_empty_confirmed:(not artifacts_required) name entry.%{"created"} nonce with
        | Error (Os_error _) ->
            E.log "restore: intent not recorded";
            let* () = withdraw_intent name entry in
            Ok
              (Error
                 (result "not-restored" "not-started"
                    intent_write_failure
                    []))
        | Error e -> Error e
        | Ok () -> (
            let intent = { Intent.nonce; created = None } in
            let agent = entry.%{"agent"} in
            let conversation =
              if G7b_py.truthy agent && G7b_py.truthy agent.%{"session_id"} then [ G7b_py.to_str agent.%{"session_id"} ]
              else []
            in
            match guard (fun () -> create_exact ~empty name entry intent) with
            | Error Cancelled ->
                remember_conversations st conversation;
                Error Cancelled
            | Error _ ->
                E.log "restore: creation not confirmed";
                remember_conversations st conversation;
                Ok
                  (Error
                     (result "host-error" "uncertain"
                        "ptyhost did not confirm the creation; the session may still appear: repeat the same request" []))
            | Ok (Some refusal) ->
                let* () = withdraw_intent name entry in
                Ok (Error refusal)
            | Ok None ->
                remember_conversations st conversation;
                Ok (Ok intent)))

  let session_of listed name (intent : Intent.t) =
    match List.find_opt (fun s -> G7b_py.eq (get s "name") (`String name)) listed with
    | None -> None
    | Some live ->
        if not (G7b_py.eq (get (G7b_py.meta live) "nonce") (`String intent.nonce)) then None
        else (
          match intent.created with
          | Some c when not (G7b_py.eq (get live "created") c) -> None
          | Some _ | None -> Some live)

  let exact_target_verified listed name entry (intent : Intent.t) live =
    let meta = G7b_py.meta live in
    let created = get live "created" in
    let agent = get entry "agent" in
    List.length (List.filter (fun row -> get row "name" = `String name) listed) = 1
    && List.length (List.filter (fun row -> get (G7b_py.meta row) "nonce" = `String intent.nonce) listed) = 1
    && G7b_py.finite_number created && not (G7b_py.eq created entry.%{"created"})
    && (not (G7b_py.truthy agent) || get meta "known_agent" = get agent "type")
    && (match marker_field entry "target_name" with `Null -> true | `String target -> target = name | _ -> false)

  let finish_exact ~artifacts_required name entry created listed nonce =
    let transfer () = transfer_mail ~expected_nonce:nonce entry name listed in
    let* early_mail = if artifacts_required || E.durable_page_resumes () then transfer () else Ok None in
    let* () = if not (E.durable_page_resumes ()) then Ok () else
        let initial = get entry "restoring" = `Null in
        let* restored = restore_org_once name entry name created nonce ~initial in
        if not restored then E.log "restore: organisation not restored";
        Ok () in
    (* A required catalogue repair may take longer than Mail's retention window. *)
    let* () =
      if (not artifacts_required) || E.artifact_transfer name entry.%{"created"} name created then Ok ()
      else Error (unavailable artifact_transfer_unverified)
    in
    let* () = E.board_transfer name entry.%{"created"} name created in
    E.purge_board name;
    let* mail_warning = if artifacts_required || E.durable_page_resumes () then Ok early_mail else transfer () in
    match mail_warning with
    | Some w -> Error (Crash w)
    | None ->
        let* () = E.drop_lost [ name ] ~required:true in
        let* restored = if E.durable_page_resumes () then Ok true
          else organisation_caught (restore_organisation name entry.%{"org"}) in
        if not restored then E.log "restore: organisation not restored";
        Ok ()

  let complete_exact ~artifacts_required name entry marked =
    let agent = entry.%{"agent"} in
    let host_error () =
      Ok (result "host-error" "uncertain" "ptyhost did not answer; the session may exist: repeat the same request" [])
    in
    let found =
      match E.list () with
      | Error Cancelled -> Error Cancelled
      | Error _ -> Ok `Host_error
      | Ok listed -> (
          try
            match List.find_opt (fun s -> G7b_py.eq (get s "name") (`String name)) listed with
            | None -> Ok `Interrupted
            | Some _ -> (
                match marked with
                | `Malformed -> Ok `Host_error
                | `Intent intent -> (
                    match session_of listed name intent with
                    | None -> Ok `Interrupted
                    | Some live when E.durable_page_resumes () && not (exact_target_verified listed name entry intent live) ->
                        Ok `Interrupted
                    | Some live -> Ok (`Live (live, listed, intent))))
          with G7b_py.Crash _ -> Ok `Host_error)
    in
    match found with
    | Error e -> Error e
    | Ok `Host_error -> host_error ()
    | Ok `Interrupted ->
        Ok
          (result "restore-interrupted" "uncertain"
             "No session of this offer is running (it ended, was never created, or the host does not show it yet): \
              discard the offer, or repeat the request"
             [])
    | Ok (`Live (live, _, (intent : Intent.t))) when Option.is_none (G7b_py.get live "created") ->
        (* [live["created"]]: a KeyError the binding swallows ([LookupError]), then one the completion's
           [except Exception] raises again when it answers: nothing is bound, transferred or dropped. *)
        if Option.is_none intent.created then E.log "restore: birth date not recorded";
        E.log "restore: created but not completed";
        Error (Crash "KeyError: 'created'")
    | Ok (`Live (live, listed, (intent : Intent.t))) -> (
        (
            let created = get live "created" in
            let finished =
              guard @@ fun () ->
              let* () =
                match intent.created with
                | Some _ when not (E.durable_page_resumes ()) || marker_field entry "target_name" <> `Null -> Ok ()
                | Some _ | None -> (
                    match E.bind_restoring name entry.%{"created"} intent.nonce name created with
                    | Ok () -> Ok ()
                    | Error (Os_error _) ->
                        E.log "restore: birth date not recorded";
                        if artifacts_required || E.durable_page_resumes () then Error (unavailable artifact_transfer_unverified) else Ok ()
                    | Error e -> Error e)
              in
              finish_exact ~artifacts_required name entry created listed intent.nonce
            in
            match finished with
            | Error Cancelled -> Error Cancelled
            | Error _ ->
                Ok
                  (result "completion-failed" "created" "The session exists; repeat the same request to complete"
                     [ ("id", `String name); ("created", created) ])
            | Ok () ->
                Ok
                  (`Assoc
                    [
                      ("ok", `Bool true); ("id", `String name); ("created", created);
                      ("resumed", `Bool (G7b_py.truthy agent)); ("guarded", `Bool true);
                      ("previous", `Assoc [ ("name", `String name); ("created", entry.%{"created"}) ]);
                    ])))

  let exact_identity entry expected =
    let marked = match G7b_py.get entry "restoring" with Some `Null | None -> false | Some _ -> true in
    let* resolved, reason = if marked then E.restore_identity entry else E.restore_identity_on_disk entry in
    guard @@ fun () ->
    let agent = resolved.%{"agent"} in
    let resume_id = expected.%{"resume_id"} in
    match reason with
    | Some (("contested" | "not found") as r) when G7b_py.truthy agent && G7b_py.truthy resume_id ->
        let why = List.hd (String.split_on_char ':' (fst (List.assoc r not_relaunched))) in
        Ok (resolved, Some (result "not-resumable" "not-started" (why ^ ": a guarded restore does not start a plain shell") []))
    | Some _ | None ->
        let sid = if G7b_py.truthy agent then agent.%{"session_id"} else `Null in
        if not (G7b_py.eq sid resume_id) then
          Ok
            ( resolved,
              Some
                (result "expected-mismatch" "not-started" "The offer is not the expected one"
                   [ ("mismatched", `List [ `String "resume_id" ]) ]) )
        else Ok (resolved, None)

  let intent_of_marker marker =
    match if G7b_py.is_dict marker then get marker "nonce" else `Null with
    | `String nonce ->
        Some { Intent.nonce; created = (match G7b_py.get marker "created" with Some c -> Some c | None -> None) }
    | _ -> None

  let restore_exact ?(recovery = `Null) st expected =
    guard @@ fun () ->
    let name = G7b_py.to_str expected.%{"name"} in
    E.with_lock `Restore @@ fun () ->
    let* data = E.sessions () in
    let* running = running_conversations data in
    E.with_lock `Organisation @@ fun () ->
    let* entry = E.lost_entry name in
    match entry with
    | None -> Ok (result "not-found" "not-started" "Not found, already restored or folder gone" [])
    | Some entry -> (
        let* mismatch = E.offer_mismatch entry expected in
        let differs = List.filter (fun k -> k <> "resume_id") mismatch in
        if differs <> [] then
          Ok
            (result "expected-mismatch" "not-started" "The offer is not the expected one"
               [ ("mismatched", `List (List.map (fun k -> `String k) differs)) ])
        else
          let* entry, refusal = exact_identity entry expected in
          match refusal with
          | Some r -> Ok r
          | None -> (
              let mode = if G7b_py.is_dict recovery then get recovery "mode" else `Null in
              let empty = mode = `String "empty" in
              let recover = recovery <> `Null in
              let marker = G7b_py.get_or_null entry "restoring" in
              let field name = if G7b_py.is_dict marker then get marker name else `Null in
              if recover && ((mode <> `String "empty" && mode <> `String "history" && mode <> `String "finish")
                             || not (G7b_py.eq recovery (recovery_binding ~mode:(G7b_py.to_str mode) entry))
                             || not (bound_claude entry)
                             || (mode = `String "finish" && marker = `Null)
                             || (empty && marker = `Null && E.first_interaction entry <> "empty")) then
                Ok (result "expected-mismatch" "not-started" "Claude recovery refused; the recovery offer changed" [])
              else if field "ordinary_resumed" <> `Null then
                Ok (result "restore-interrupted" "uncertain"
                      "A page restore is in progress for this offer: repeat the page restore, or discard the offer" [])
              else if marker = `Null && E.unavailable_pi_profile_offer entry then
                Ok (result "launch-refused" "not-started" pi_profile_unavailable [ ("status", `Int 409) ])
              else
                let artifacts_required =
                  match field "artifacts_empty_confirmed" with
                  | `Bool empty -> not empty
                  | _ -> E.artifact_required name entry.%{"created"}
                in
                let* marked =
                  if marker = `Null then
                    Result.map (Result.map (fun i -> `Intent i))
                      (start_exact ~empty ~artifacts_required st name entry running)
                  else
                    match intent_of_marker marker with
                    | Some i -> Ok (Ok (`Intent i))
                    | None -> Ok (Ok `Malformed)
                in
                match marked with Error r -> Ok r
                | Ok marked -> complete_exact ~artifacts_required name entry marked))

  (* ---- the routes ---- *)

  let restore st ~body =
    let* body = G7b_body.json_object body in
    let* () = E.declared_accounts () in
    if G7b_py.get body "expected" <> None then
      let* expected = expected_body body in
      let* r = restore_exact ~recovery:(get body "recovery") st expected in
      Ok (G7b_body.json (`Assoc [ ("results", `Assoc [ (G7b_py.to_str (G7b_py.item expected "name"), r) ]) ]))
    else if get body "recovery" <> `Null then Error (bad_request "Recovery requires an exact restore offer")
    else
      let* names = names_of body in
      E.with_lock `Restore @@ fun () ->
      let* data = E.sessions () in
      let* running = running_conversations data in
      let running = ref (running @ recent_conversations st @ E.resuming_conversations ()) in
      let before = !running in
      let* names = E.by_rank names in
      let results = ref [] in
      let outcome =
        List.fold_left
          (fun acc name ->
            let* () = acc in
            let* r = restore_one st running name in
            results := List.remove_assoc name !results @ [ (name, r) ];
            Ok ())
          (Ok ()) names
      in
      remember_conversations st (List.sort_uniq compare (List.filter (fun s -> not (List.mem s before)) !running));
      let* () = outcome in
      Ok (G7b_body.json (`Assoc [ ("results", `Assoc !results) ]))

  let discard ~body =
    let* body = G7b_body.json_object body in
    let* names = names_of body in
    let* entries =
      E.with_lock `Organisation @@ fun () ->
      let* entries =
        List.fold_left
          (fun acc name ->
            let* l = acc in
            let* e = E.lost_entry name in
            Ok (l @ [ e ]))
          (Ok []) names
      in
      let* () = E.drop_lost names ~required:false in
      Ok entries
    in
    let* () =
      List.fold_left
        (fun acc entry ->
          let* () = acc in
          match entry with
          | None -> Ok ()
          | Some entry ->
              guard @@ fun () ->
              let name = G7b_py.to_str entry.%{"name"} in
              E.artifact_remove name entry.%{"created"};
              let* () = E.board_remove name entry.%{"created"} in
              E.purge_board name;
              Ok ())
        (Ok ()) entries
    in
    Ok (G7b_body.json (`Assoc [ ("ok", `Bool true) ]))
end
