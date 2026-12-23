(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Sessions_state = Mesh_session_state.Sessions_state
module Event_state = Mesh_session_state.Event_state
module Hook_event = Mesh_session_state.Hook_event

type json = Yojson.Safe.t

(* ---------------------------------------------------------------- GET /api/sessions *)

let sessions_wait_setting = function
  | None | Some "" -> 2.
  | Some text ->
      let n = String.length text in
      let digit c = c >= '0' && c <= '9' in
      let rec int_part i = if i < n && digit text.[i] then int_part (i + 1) else i in
      let i = int_part 0 in
      let rec frac j = if j < n && digit text.[j] then frac (j + 1) else j in
      let ok =
        i >= 1 && i <= 6
        && (i = n || (text.[i] = '.' && frac (i + 1) = n))
      in
      if ok then float_of_string text
      else begin
        Printf.printf
          "session-mesh: MESH_SESSIONS_WAIT=%s is not a number of seconds; \
           using 2\n\
           %!"
          (("'" ^ text ^ "'"));
        2.
      end

(* request.query.get("since", ""): the first value, decoded *)
let since_of request =
  let uri = Uri.of_string (Http.Request.resource request) in
  Uri.get_query_param uri "since"

let sessions hub ~client_version ~sessions_wait ~wait_complete
    (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  let since = Sessions_state.parse_since (since_of ctx.request) in
  (match since with
  | None -> Front_state.wait hub ~seconds:sessions_wait ~wait_complete
  | Some _ -> Front_state.call hub Front_state.Want_round);
  let text =
    Front_state.call hub
      (Front_state.Answer { since; client_version = client_version () })
  in
  Json_api.respond (Json_api.json_response 200 text)

(* ---------------------------------------------------------------- POST /api/event *)

let event_body_max = 8192
let event_detail_max = 2048

let too_many_requests () =
  Ws_http.respond
    ~headers:
      (Http.Header.of_list
         [
           ("Content-Type", "text/plain; charset=utf-8");
           ("Retry-After", "1");
         ])
    ~status:(Http.Status.of_int 429) "429: Too Many Requests"

let event_error ~request (e : Hook_event.error) =
  let error =
    match e with
    | Hook_event.Too_large ->
        Json_api.Entity_too_large { max_size = event_body_max }
    | Hook_event.Detail_too_large ->
        Json_api.Entity_too_large { max_size = event_detail_max }
    | Hook_event.Not_an_object | Hook_event.Unknown_field
    | Hook_event.Invalid_version | Hook_event.Invalid_type
    | Hook_event.Invalid_date | Hook_event.Invalid_id
    | Hook_event.Invalid_detail ->
        Json_api.Bad_request (Hook_event.message e)
  in
  Json_api.respond (Json_api.error ~request error)

(* Python's truth value of a JSON value. *)
let truthy : json -> bool = function
  | `Null | `Bool false -> false
  | `Int 0 -> false
  | `Float f -> f <> 0.
  | `String "" | `List [] | `Assoc [] -> false
  | `Bool true | `Int _ | `Intlit _ | `String _ | `List _ | `Assoc _ -> true

(* item.get("created") == created *)
let same_created (value : json) created =
  match value with
  | `Int i -> float_of_int i = created
  | `Float f -> f = created
  | `Bool b -> (if b then 1. else 0.) = created
  | `Intlit _ | `Null | `String _ | `List _ | `Assoc _ -> false

(* What makes [server.py] raise inside its handler: aiohttp's 500. *)
exception Python_error

let get fields key = Option.value ~default:`Null (List.assoc_opt key fields)

(* [_session_agent] over the judged list reply: the configured agent and the
   leader of this live incarnation. Iterating a reply that is not a list
   raises in Python unless it is empty text. *)
let session_agent (reply : json) ~name ~created =
  let items =
    match reply with
    | `List items -> items
    | `String "" -> []
    | `String _ | `Assoc _ | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ ->
        raise Python_error
  in
  let rec find = function
    | [] -> (None, `Null, `Null, None)
    | `Assoc item :: rest ->
        if get item "name" = `String name && same_created (get item "created") created
        then
          let meta =
            match get item "meta" with
            | `Assoc m -> m
            | m when not (truthy m) -> []
            | _ -> raise Python_error
          in
          let known = get meta "known_agent" in
          let agent = if truthy known then known else get meta "agent" in
          let agent =
            match agent with `String a when a <> "" -> Some a | _ -> None
          in
          let tracked = match get item "first_interaction_nonce" with
            | `String nonce -> Some nonce
            | `Null | `Bool _ | `Float _ | `Int _ | `Intlit _ | `List _ | `Assoc _ -> None in
          (agent, get item "pid", get item "created", tracked)
        else find rest
    | (`List _ | `String _ | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _)
      :: _ ->
        raise Python_error
  in
  find items

let json_reply text = Json_api.respond (Json_api.json_response 200 text)
let applied_false reason = json_reply (Printf.sprintf {|{"ok": true, "applied": false, "reason": "%s"}|} reason)

(* respawn.EVIDENCE_RE on "hook:<name>": the name part *)
let evidence_name s =
  let n = String.length s in
  n >= 1 && n <= 48
  && String.for_all
       (fun c ->
         (c >= 'A' && c <= 'Z')
         || (c >= 'a' && c <= 'z')
         || (c >= '0' && c <= '9')
         || c = '_' || c = '.' || c = '-')
       s

let rec event hub (agent_proof : Auth.agent Auth.request)
    (ctx : Route_handler.context) =
  let effects = Front_state.effects hub in
  let live = Auth.agent_session agent_proof in
  let name = Session_token.Session_name.to_string (Session_token.live_session live) in
  let created = Session_token.live_created live in
  let nonce = Session_token.Nonce.to_string (Session_token.live_nonce live) in
  let incarnation = Event_state.Incarnation.make ~name ~nonce in
  (* an invalid envelope spends a token too; the body is not read before *)
  if not (Front_state.call hub (Front_state.Take_token incarnation)) then
    too_many_requests ()
  else
    match Json_api.read_body ~cap:event_body_max ctx.body with
    | Error `Unreadable -> Json_api.unreadable
    | Ok body -> (
        let request = ctx.request in
        let record =
          Result.bind (Hook_event.decode_body body.bytes)
            (Hook_event.of_body ~now:(effects.wall ()) ~steady:(effects.mono ()))
        in
        match record with
        | Error e -> event_error ~request e
        | Ok ev -> (
            match effects.host (`Assoc [ ("op", `String "list") ]) with
            | Front_state.Refused text ->
                Json_api.respond (Json_api.text 400 text)
            | Front_state.Unreachable ->
                Json_api.respond
                  (Json_api.text 503 Host_request.unreachable_text)
            | Front_state.Refused_not_text ->
                Json_api.respond
                  (Json_api.error ~request Json_api.Internal_server_error)
            | Front_state.Reply reply -> (
                match session_agent reply ~name ~created with
                | exception Python_error ->
                    Json_api.respond
                      (Json_api.error ~request Json_api.Internal_server_error)
                | agent, leader, listed_created, tracked ->
                    answer hub effects ~name ~created ~listed_created ~nonce ~tracked
                      ~incarnation ev ~agent ~leader)))

and answer hub effects ~name ~created ~listed_created ~nonce ~tracked ~incarnation ev
    ~agent ~leader =
  let detail = Option.value ~default:[] ev.Hook_event.detail in
  let reason = Front_state.call hub (Front_state.Foreign (incarnation, ev, agent)) in
  let reason, pi_process =
    match reason with
    | Some r -> (Some (Event_state.foreign_reason r), None)
    | None when get detail "source" = `String "pi" -> (
        let pi =
          match (agent, leader, get detail "pid") with
          | Some "pi", `Int leader, `Int reported when reported > 0 ->
              effects.Front_state.pi_foreground ~leader ~reported
          | _ -> None
        in
        match pi with
        | None -> (Some "foreign_process", None)
        | Some _ -> (None, pi))
    | None -> (None, None)
  in
  match reason with
  | Some reason ->
      let reported =
        match get detail "source" with
        | `String s -> "'" ^ s ^ "'"
        | `Null -> "None"
        | v -> Yojson.Safe.to_string v
      in
      effects.log
        (Printf.sprintf
           "event: ignored %s for %s: %s (session agent %s, reported source %s)"
           (Hook_event.kind_to_string ev.kind)
           name reason
           (Option.value ~default:"None" agent)
           reported);
      applied_false reason
  | None -> (
      (* Hooks are another authoritative input source. Withdraw empty evidence
         before acknowledging a Claude activity report, even when it did not
         come from a PTY write or the native mail socket. *)
      let recorded = match agent, tracked with
        | Some "claude", Some tracked when tracked = nonce ->
            let confirmed = get detail "hook" = `String "UserPromptSubmit" in
            (match effects.host (`Assoc [("op", `String "record_interaction_if");
                         ("name", `String name); ("created", listed_created);
                         ("confirmed", `Bool confirmed)]) with
             | Front_state.Reply (`Assoc fields) when get fields "ok" = `Bool true -> true
             | Front_state.Reply _ | Front_state.Refused _ | Front_state.Refused_not_text | Front_state.Unreachable ->
                 Eio_unix.run_in_systhread (fun () ->
                   match Mesh_first_interaction.directory () with
                   | None -> false
                   | Some directory -> Mesh_first_interaction.revoke ~confirmed ~directory ~name ~created ~nonce ()))
        | _ -> true in
      if not recorded then Json_api.respond (Json_api.text 503 "First interaction evidence could not be recorded")
      else match
        Front_state.call hub
          (Front_state.Record { incarnation; event = ev; pi_process })
      with
      | Front_state.Duplicate -> applied_false "duplicate"
      | Front_state.Stale -> applied_false "stale"
      | Front_state.Applied { previous } ->
          (* best effort: a host without the operation refuses it; the
             incarnation is written as the host listed it *)
          let cancel_pending () =
            match
              ( Pty_value.Name.of_string name,
                Pty_value.Created.of_json listed_created )
            with
            | Some name, Some created -> (
                match effects.pty (Pty_op.Cancel_submit { name; created }) with
                | Ok
                    ( Pty_op.Cancelled _ | Pty_op.Cancel_stale
                    | Pty_op.Cancel_other _ )
                | Error _ ->
                    ())
            | None, _ | _, None -> ()
          in
          (match ev.kind with
          | Hook_event.Done -> effects.wake_trigger ()
          | Hook_event.Working | Hook_event.Waiting_permission
          | Hook_event.Waiting_question | Hook_event.Error -> (
              match previous with
              | Some Hook_event.Done -> cancel_pending ()
              | Some
                  ( Hook_event.Working | Hook_event.Waiting_permission
                  | Hook_event.Waiting_question | Hook_event.Error )
              | None ->
                  ()));
          (match (agent, get detail "session") with
          | Some a, `String sid when a <> "pi" ->
              let evidence =
                match get detail "hook" with
                | `String h when evidence_name h -> "hook:" ^ h
                | _ -> "hook:report"
              in
              effects.claim_conversation
                {
                  Front_state.name;
                  created;
                  nonce;
                  agent = a;
                  sid;
                  evidence;
                  fill_only = List.mem a [ "gemini"; "agy"; "vibe" ];
                }
          | _ -> ());
          json_reply {|{"ok": true, "applied": true}|})

let event_routes hub =
  [ Route_handler.Native (Route_registry.post_api_event, event hub) ]

let routes hub ~client_version ~sessions_wait ~wait_complete =
  Route_handler.
    [
      Native
        ( Route_registry.get_api_sessions,
          sessions hub ~client_version ~sessions_wait ~wait_complete );
    ]
  @ event_routes hub
