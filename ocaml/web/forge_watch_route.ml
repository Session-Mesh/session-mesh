(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Watch = Mesh_watch_dispatch
module Store = Mesh_watch_store

type backend = {
  identity : G4_routes.backends;
  store : Store.t;
  hooks : Watch.hooks;
  notice_consent : recipient:Mesh_mail_ids.Identity.t -> binding:string -> bool option;
  session_info : Session_info_route.session Mesh_connector_host.Session_info.provider;
  wake : Mail_wake.t option;
  credential : account:Mesh_forge_watch_api.account option -> string -> bool;
  credentials : Forge_watch_credentials.backend;
  auto_approve : string -> bool;
  auto_approve_on : bool;
  live : Mesh_mail_ids.Identity.t -> bool;
  connect : Store.grant -> unit;
  disconnect : Store.grant -> unit;
  spawn : (unit -> unit) -> unit;
  now : unit -> float;
}

let reply_json status value =
  Json_api.json_response ~cache_control:"no-store" status (Yojson.Safe.to_string value)

let error status code =
  reply_json status (`Assoc [ ("ok", `Bool false); ("error", `String code) ])

let ok fields = reply_json 200 (`Assoc (("ok", `Bool true) :: fields))

module Api = Mesh_forge_watch_api

let refusal r = error (Api.refusal_status r) (Api.refusal_code r)

let storage_error = function
  | Store.Invalid -> error 400 "invalid_fields"
  | Limit -> refusal Api.Limit
  | Revoked -> error 403 "denied"
  | Storage -> error 503 "unavailable"

let failure = function
  | Watch.Denied -> error 403 "denied"
  | Forge_failed -> error 502 "forge_unavailable"
  | Storage e -> storage_error e

let hex64 s =
  String.length s = 64
  && String.for_all (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false) s

let mutate b f =
  match b.wake with
  | Some wake -> Mail_wake.mutate wake f
  | None -> b.identity.blocking f

let granted b ~recipient ~binding = b.notice_consent ~recipient ~binding = Some true

let allowed_bindings b ~recipient =
  let select (sub : Store.subscription) =
    if Mesh_mail_ids.Identity.equal sub.recipient recipient
       && b.notice_consent ~recipient ~binding:sub.binding <> Some false
    then Some sub.binding else None
  in
  b.identity.blocking (fun () -> Store.subscriptions b.store)
  |> Result.map (List.filter_map select)

(* The register path of a granted pair: the existing watch, or the baseline
   read then the watch (Store.register checks the grant again in its own
   transaction, in the activation read before the baseline). A grant allows
   notices and wakes. *)
let watch b ~recipient ~binding =
  match Watch.register b.hooks b.store ~recipient ~binding with
  | Error e -> Error e
  | Ok watch -> (
      match mutate b (fun () -> Store.decide_notices b.store watch ~allow:true) with
      | Ok () -> Ok watch
      | Error e -> Error (Watch.Storage e))

(* Validate and canonicalize, check that the host has a credential file (not
   read here), then the pair's row: nothing reaches the forge before a grant. *)
let register b ~recipient ~account text =
  match Forge_watch_provider.canonical text with
  | None -> refusal Api.Invalid_request
  | Some request when not (b.credential ~account request.host) ->
      refusal Api.Forge_unconfigured
  | Some request -> (
      let binding = Forge_watch_provider.binding request account in
      match
        mutate b (fun () ->
            Store.request b.store ~recipient ~binding
              ~auto:(account = None && b.auto_approve request.host) ~now:(b.now ()))
      with
      | Error e -> storage_error e
      | Ok (Store.Awaiting_owner grant) ->
          reply_json Api.pending_status (Api.pending grant.request_id)
      | Ok Store.Refused -> refusal Api.Refused
      | Ok (Store.Allowed grant) -> (
          b.connect grant;
          match watch b ~recipient ~binding with
          | Ok watch -> ok [ ("watch_id", `String (Store.id watch)) ]
          | Error e -> failure e))

let reply b ~recipient fields =
  match List.sort compare fields with
  | [ ("op", `String "status") ] -> ok [ ("available", `Bool true) ]
  | [ ("op", `String "register"); ("request", `String text) ] ->
      register b ~recipient ~account:None text
  | [ ("account", `String alias); ("op", `String "register"); ("request", `String text) ] -> (
      match Api.account alias with
      | None -> refusal Api.Invalid_request
      | Some account -> register b ~recipient ~account:(Some account) text)
  | [ ("account", _); ("op", `String "register"); ("request", `String _) ] ->
      refusal Api.Invalid_request
  | [ ("op", `String "inbox") ] -> (
      let ( let* ) = Result.bind in
      (* the notices of granted watches, then those of watches stopped at the
         event limit: the agent reads why its watch stopped *)
      let result =
        let* bindings = allowed_bindings b ~recipient in
        let* active =
          b.identity.blocking (fun () -> Store.notices_with_binding b.store ~recipient ~bindings)
        in
        let* stopped =
          b.identity.blocking (fun () -> Store.limit_notices_with_binding b.store ~recipient)
        in
        Ok (active, stopped)
      in
      match result with
      | Ok (active, stopped) ->
          let message (binding, (d : Store.delivery)) =
            let account = Option.bind (Api.selection binding) (fun (_, account) -> account) in
            `Assoc
              ([ ("delivery_id", `String d.id); ("text", `String d.event.text) ]
               @ Api.account_field account)
          in
          let granted_message ((binding, _) as notice) =
            if granted b ~recipient ~binding then Some (message notice) else None
          in
          ok
            [ ( "messages",
                `List (List.filter_map granted_message active @ List.map message stopped) ) ]
      | Error e -> storage_error e)
  | [ ("delivery_id", `String id); ("op", `String "ack") ] when hex64 id -> (
      let ( let* ) = Result.bind in
      let result =
        let* bindings = allowed_bindings b ~recipient in
        mutate b (fun () -> Store.acknowledge_notice ~bindings b.store ~recipient ~id)
      in
      match result with
      | Ok true -> ok []
      | Ok false -> error 404 "not_found"
      | Error e -> storage_error e)
  | _ -> error 400 "invalid_fields"

let cap = 4096

let with_object ?(cap = cap) ?(decode = Json_api.decode_object) (ctx : Route_handler.context) k =
  if not (Py_request.query_empty (Py_request.query ctx.request)) then
    Json_api.respond (error 400 "invalid_fields")
  else
    match Json_api.read_body ~cap ctx.body with
    | Error `Unreadable -> Json_api.unreadable
    | Ok body when Json_api.over ~cap body -> Json_api.respond (error 413 "too_large")
    | Ok body ->
        Json_api.respond
          (match decode ~max_bytes:cap body.bytes with
          | Error `Invalid -> error 400 "invalid_fields"
          | Ok fields -> k fields)

let handle b agent (ctx : Route_handler.context) =
  with_object ctx (fun fields ->
      match G4_routes.context b.identity agent ctx with
      | Error response -> response
      | Ok (identity, _) -> (
          match G4_routes.identity_json identity with
          | None -> error 403 "denied"
          | Some recipient -> reply b ~recipient fields))

let not_found = error 404 "not_found"

let selected_account (grant : Store.grant) ~matches =
  Option.fold ~none:false ~some:(fun (_, account) -> matches account)
    (Forge_watch_provider.selection grant.request)

(* The owner's answer to a pending request of a live incarnation. After a
   yes, the grant is committed first; the baseline and the watch follow in
   the background (a failure leaves the grant for the agent's next
   register to retry). *)
let decision b owner ctx =
  with_object ctx (fun fields ->
      let decision =
        match List.sort compare fields with
        | [ ("decision", `String ("yes" | "no" as answer)) ] -> Some (answer, None)
        | [ ("account", `String account); ("decision", `String ("yes" | "no" as answer)) ] ->
            Option.map (fun account -> (answer, Some account)) (Api.account account)
        | _ -> None
      in
      match decision with
      | Some (answer, account) -> (
          let id =
            Route_handler.variable
              Route_registry.post_api_forge_watch_requests_id_decision "id" owner
          in
          match b.identity.blocking (fun () -> Store.awaiting b.store ~id) with
          | Error e -> storage_error e
          | Ok None -> not_found
          | Ok (Some pending) when not (b.live pending.incarnation) -> not_found
          | Ok (Some pending) -> (
              let allow = answer = "yes" in
              if not (selected_account pending ~matches:(fun expected ->
                  (not allow && account = None) || account = expected))
              then error 400 "invalid_fields"
              else
              match
                mutate b (fun () -> Store.decide b.store ~id ~allow ~now:(b.now ()))
              with
              | Error e -> storage_error e
              | Ok None -> not_found
              | Ok (Some grant) ->
                  if grant.state = `Granted then begin
                    b.connect grant;
                    b.spawn (fun () ->
                        ignore
                          (watch b ~recipient:grant.incarnation ~binding:grant.request))
                  end;
                  ok []))
      | _ -> error 400 "invalid_fields")

(* Stop a granted watch: the grant becomes revoked (stopped) and its watch
   inactive in the same transaction. The owner may resume it. *)
let revoke b owner ctx =
  with_object ctx (fun fields ->
      match fields with
      | [] -> (
          let id =
            Route_handler.variable Route_registry.post_api_forge_watch_grants_id_revoke
              "id" owner
          in
          match mutate b (fun () -> Store.revoke_grant b.store ~id ~now:(b.now ())) with
          | Error e -> storage_error e
          | Ok None -> not_found
          | Ok (Some grant) ->
              b.disconnect grant;
              ok [])
      | _ -> error 400 "invalid_fields")

(* Resume a stopped watch of a live incarnation, as an approval does: the
   grant is committed first; a fresh baseline and the reactivated watch follow
   in the background, so events of the pause are not delivered (a failure
   leaves the grant for the agent's next register to retry). *)
let resume b owner ctx =
  with_object ctx (fun fields ->
      let account =
        match fields with
        | [] -> Some None
        | [ ("account", `String alias) ] -> Option.map Option.some (Api.account alias)
        | _ -> None
      in
      match account with
      | Some account -> (
          let id =
            Route_handler.variable Route_registry.post_api_forge_watch_grants_id_resume
              "id" owner
          in
          match b.identity.blocking (fun () -> Store.resumable b.store ~id) with
          | Error e -> storage_error e
          | Ok None -> not_found
          | Ok (Some stopped) when not (b.live stopped.incarnation) -> not_found
          | Ok (Some stopped) when not (selected_account stopped ~matches:(( = ) account)) ->
              error 400 "invalid_fields"
          | Ok (Some _) -> (
              match mutate b (fun () -> Store.resume_grant b.store ~id ~now:(b.now ())) with
              | Error e -> storage_error e
              | Ok None -> not_found
              | Ok (Some grant) ->
                  b.connect grant;
                  b.spawn (fun () ->
                      ignore (watch b ~recipient:grant.incarnation ~binding:grant.request));
                  ok []))
      | _ -> error 400 "invalid_fields")

let request_json (grant : Store.grant) =
  match Forge_watch_provider.selection grant.request with
  | None -> None
  | Some (request, account) ->
      let host, repository, number = Mesh_forge_reads.parts request.target in
      Some
        (`Assoc
           ([
             ("id", `String grant.request_id);
             ("state", `String "pending");
             ("recipient", Mesh_mail_ids.Identity.to_json grant.incarnation);
             ("request", `String request.binding);
             ("host", `String host);
             ("repository", `String repository);
             ("number", `Int number);
             ("created", `Float grant.requested);
           ] @ Api.account_field account))

let requests b =
  Store.requests b.store
  |> Result.map (fun pending -> `List (List.filter_map request_json pending))

let settings b =
  `Assoc [ ("enabled", `Bool true); ("autoApprove", `Bool b.auto_approve_on) ]

let credentials b _owner (ctx : Route_handler.context) =
  let credential_json (item : Forge_watch_credentials.selection) =
    `Assoc ([
      "host", `String (Forge_watch_credentials.host_name item.host);
      "revision", `String item.revision;
    ] @ Api.account_field item.account)
  in
  let response =
    if not (Py_request.query_empty (Py_request.query ctx.request)) then
      error 400 "invalid_fields"
    else
      reply_json 200 (`Assoc [
        "credentials", `List (List.map credential_json (b.credentials.list ()));
      ])
  in
  Json_api.respond response

let renew_credential b owner ctx =
  let request = Auth.view owner in
  let decode ~max_bytes text =
    match Mesh_jsonl_value.decode_no_duplicates
      { max_bytes; max_depth = 8; invalid_utf8 = Reject } text with
    | Ok (`Assoc fields) -> Ok fields
    | Ok _ | Error _ -> Error `Invalid
  in
  let is_json value =
    let media =
      match String.index_opt value ';' with
      | None -> value
      | Some stop -> String.sub value 0 stop
    in
    String.lowercase_ascii (String.trim media) = "application/json"
  in
  match Request_view.header request "origin" with
  | Request_view.Absent | Request_view.Many | Request_view.One "" ->
      Json_api.respond (error 403 "denied")
  | Request_view.One _ -> (
      match Request_view.header request "content-type" with
      | Request_view.One content_type when is_json content_type ->
          with_object ~cap:8192 ~decode ctx (fun fields ->
              let account, fields =
                match List.sort compare fields with
                | ("account", `String alias) :: fields ->
                    (Option.map Option.some (Api.account alias), fields)
                | fields -> (Some None, fields)
              in
              let args =
                match fields with
                | [ ("host", `String "github.com"); ("revision", `String revision);
                    ("token", `String token) ]
                  when hex64 revision && Forge_watch_credentials.github_pat token ->
                    Some (revision, Forge_watch_credentials.Replace_github token)
                | [ ("host", `String "gitlab.com"); ("revision", `String revision) ]
                  when hex64 revision ->
                    Some (revision, Forge_watch_credentials.Rotate_gitlab)
                | _ -> None
              in
              match account, args with
              | Some account, Some (revision, operation) -> (
                  match b.credentials.renew ~account ~revision operation with
                  | Ok () -> ok []
                  | Error fault ->
                      let status, code = Forge_watch_credentials.response_error fault in
                      error status code)
              | _ -> error 400 "invalid_fields")
      | Request_view.Absent | Request_view.Many | Request_view.One _ ->
          Json_api.respond (error 415 "invalid_fields"))

let route backend =
  Route_handler.Native (Route_registry.post_api_forge_watch_self, handle backend)

let routes backend =
  [
    route backend;
    Route_handler.Native
      (Route_registry.post_api_forge_watch_requests_id_decision, decision backend);
    Route_handler.Native
      (Route_registry.post_api_forge_watch_grants_id_revoke, revoke backend);
    Route_handler.Native
      (Route_registry.post_api_forge_watch_grants_id_resume, resume backend);
    Route_handler.Native (Route_registry.get_api_forge_watch_credentials, credentials backend);
    Route_handler.Native
      (Route_registry.post_api_forge_watch_credentials_renew, renew_credential backend);
  ]
