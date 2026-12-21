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
  settings : Forge_watch_settings.t;
  expiry : Forge_watch_expiry.t;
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

let auto_follow b ~account host =
  match account with
  | None -> Option.value ~default:(b.auto_approve host)
      (Forge_watch_settings.policy b.settings
         ~account:{ Forge_watch_settings.host = host; alias = None })
  | Some alias -> Option.value ~default:false
      (Forge_watch_settings.policy b.settings
         ~account:{ Forge_watch_settings.host = host; alias = Some (Api.account_name alias) })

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
              ~auto:(auto_follow b ~account request.host) ~now:(b.now ()))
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

let supported_host = function "github.com" | "gitlab.com" -> true | _ -> false

let credential_account_json = function
  | None -> `Null
  | Some account -> `String (Api.account_name account)

let account_of_json = function
  | `Null -> Some None
  | `String alias -> Option.map Option.some (Api.account alias)
  | _ -> None

let has_account b host account =
  List.exists (fun (row : Forge_watch_credentials.selection) ->
      Forge_watch_credentials.host_name row.host = host && row.account = account)
    (b.credentials.list ())

let host_of_repository = function
  | `String text when String.length text <= 4096 ->
      (try
         let uri = Uri.of_string text in
         match Uri.scheme uri, Uri.host uri with
         | Some scheme, Some host
           when String.lowercase_ascii scheme = "https" && String.lowercase_ascii host = host
                && Uri.userinfo uri = None && Uri.port uri = None
                && Uri.verbatim_query uri = None && Uri.fragment uri = None
                && Uri.path uri <> "" && not (String.contains text '?') && not (String.contains text '#')
                && supported_host host -> Some host
         | _ -> None
       with Invalid_argument _ -> None)
  | _ -> None

let project_detail b id =
  let response = b.identity.host (`Assoc [ ("op", `String "project_read");
      ("version", `Int 1); ("project_id", `String id) ]) in
  match response with
  | Host_request.Reply (`Assoc fields) ->
      (match List.assoc_opt "status" fields, List.assoc_opt "project" fields with
      | Some (`String "ok"), Some (`Assoc project) ->
          (match List.assoc_opt "id" project with
          | Some (`String project_id) when project_id = id ->
              (match List.assoc_opt "repository" project with
              | Some (`Assoc repository) -> Option.bind (List.assoc_opt "url" repository) host_of_repository
              | _ -> None)
          | _ -> None)
      | _ -> None)
  | Host_request.Reply _ | Host_request.Refused _ | Host_request.Refused_not_text
  | Host_request.Unreachable -> None

let project_ids b =
  match b.identity.host (`Assoc [ ("op", `String "project_list"); ("version", `Int 1) ]) with
  | Host_request.Reply (`Assoc fields) ->
      (match List.assoc_opt "status" fields, List.assoc_opt "projects" fields with
      | Some (`String ("ok" | "uninitialized")), Some (`List projects) ->
          List.filter_map (function
              | `Assoc row ->
                  (match List.assoc_opt "id" row, List.assoc_opt "title" row with
                  | Some (`String id), Some (`String title)
                    when String.length id <= 80 && String.length title <= 240 -> Some (id, title)
                  | _ -> None)
              | _ -> None) projects
      | _ -> [])
  | Host_request.Reply _ | Host_request.Refused _ | Host_request.Refused_not_text
  | Host_request.Unreachable -> []

let configuration b _owner (ctx : Route_handler.context) =
  let account_json (row : Forge_watch_credentials.selection) =
    let account = { Forge_watch_settings.host = Forge_watch_credentials.host_name row.host;
                    alias = Option.map Api.account_name row.account } in
    let automatic = Option.value ~default:(b.auto_approve account.host)
        (Forge_watch_settings.policy b.settings ~account) in
    let gitlab = if row.host <> Forge_watch_credentials.Gitlab then `Null else
      match b.credentials.inspect_gitlab ~account:row.account ~revision:row.revision with
      | None -> `Assoc [ ("available", `Bool false) ]
      | Some metadata ->
          let due = match metadata.expires_at with
            | None -> None
            | Some date -> Forge_watch_expiry.warnings b.expiry ~now:(b.now ())
                ~account:{ Forge_watch_expiry.host = account.host; alias = account.alias }
                ~expiry_date:date |> (function item :: _ -> Some item | [] -> None) in
          `Assoc [ ("available", `Bool true); ("active", `Bool metadata.active);
            ("expiresAt", Option.fold ~none:`Null ~some:(fun date -> `String date) metadata.expires_at);
            ("scopes", `List (List.map (fun scope -> `String scope) metadata.scopes));
            ("selfRotate", `Bool metadata.self_rotate);
            ("dueReminder", Option.fold ~none:`Null ~some:(fun item ->
              `String (Forge_watch_expiry.threshold_name item.Forge_watch_expiry.threshold)) due) ]
    in
    `Assoc ([ ("host", `String account.host); ("account", credential_account_json row.account);
              ("revision", `String row.revision); ("automaticWatch", `Bool automatic);
              ("gitlab", gitlab) ])
  in
  let default_json = match Forge_watch_settings.defaults b.settings with
    | None -> []
    | Some rows -> List.map (fun (host, account) ->
        `Assoc [ ("host", `String host); ("account", Option.fold ~none:`Null
          ~some:(fun account -> Option.fold ~none:`Null ~some:(fun a -> `String a)
            account.Forge_watch_settings.alias) account) ]) rows
  in
  let projects = project_ids b |> List.filter_map (fun (id, title) ->
      match project_detail b id with
      | None -> None
      | Some host ->
          let selected = Forge_watch_settings.project b.settings ~project_id:id ~host in
          Some (`Assoc [ ("id", `String id); ("title", `String title); ("host", `String host);
            ("selection", (match selected with
              | Some Forge_watch_settings.Inherit | None -> `Assoc [ ("mode", `String "inherit") ]
              | Some (Forge_watch_settings.Explicit account) ->
                  `Assoc [ ("mode", `String "account"); ("account", Option.fold ~none:`Null
                    ~some:(fun alias -> `String alias) account.alias) ])) ]) )
  in
  let response =
    if not (Py_request.query_empty (Py_request.query ctx.request)) then error 400 "invalid_fields"
    else reply_json 200 (`Assoc [
      ("accounts", `List (List.map account_json (b.credentials.list ())));
      ("defaults", `List default_json);
      ("projects", `List projects);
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

let owner_json_post owner ctx ~cap run =
  let request = Auth.view owner in
  let media_type value =
    let media = match String.index_opt value ';' with
      | None -> value | Some stop -> String.sub value 0 stop in
    String.lowercase_ascii (String.trim media) = "application/json"
  in
  match Request_view.header request "origin" with
  | Request_view.Absent | Request_view.Many | Request_view.One "" ->
      Json_api.respond (error 403 "denied")
  | Request_view.One _ ->
      (match Request_view.header request "content-type" with
      | Request_view.One content_type when media_type content_type ->
          let decode ~max_bytes text =
            match Mesh_jsonl_value.decode_no_duplicates
              { max_bytes; max_depth = 8; invalid_utf8 = Reject } text with
            | Ok (`Assoc fields) -> Ok fields
            | Ok _ | Error _ -> Error `Invalid
          in
          with_object ~cap ~decode ctx run
      | Request_view.Absent | Request_view.Many | Request_view.One _ ->
          Json_api.respond (error 415 "invalid_fields"))

let set_default b owner ctx =
  owner_json_post owner ctx ~cap:4096 (fun fields ->
      match List.sort compare fields with
      | [ ("account", account); ("host", `String host) ] when supported_host host ->
          (match account_of_json account with
          | Some selected when Option.fold ~none:true ~some:(fun a -> has_account b host (Some a)) selected ->
              let selected = Option.map (fun a -> { Forge_watch_settings.host; alias = Some (Api.account_name a) }) selected in
              (match Forge_watch_settings.set_default b.settings ~host ~account:selected with
              | Ok () -> ok [] | Error `Invalid -> error 400 "invalid_fields"
              | Error `Unavailable -> error 503 "unavailable")
          | _ -> error 409 "account_unavailable")
      | _ -> error 400 "invalid_fields")

let add_account b owner ctx =
  owner_json_post owner ctx ~cap:8192 (fun fields ->
      match List.sort compare fields with
      | [ ("account", account); ("host", `String host); ("token", `String token) ]
        when supported_host host ->
          (match account_of_json account with
          | None -> error 400 "invalid_fields"
          | Some account ->
              (match b.credentials.add ~host ~account ~token with
              | Error fault ->
                  let status, code = Forge_watch_credentials.response_error fault in error status code
              | Ok () ->
                  let row = List.find_opt (fun (item : Forge_watch_credentials.selection) ->
                      Forge_watch_credentials.host_name item.host = host && item.account = account)
                      (b.credentials.list ()) in
                  (match row with
                  | Some item -> ok [ ("host", `String host);
                      ("account", credential_account_json item.account); ("revision", `String item.revision) ]
                  | None -> error 503 "credential_unavailable")))
      | _ -> error 400 "invalid_fields")

let replace_credential b owner ctx =
  owner_json_post owner ctx ~cap:8192 (fun fields ->
      let account, fields = match List.sort compare fields with
        | ("account", value) :: rest -> (Some value, rest)
        | fields -> (Some `Null, fields) in
      match account, fields with
      | Some account, [ ("host", `String host); ("revision", `String revision); ("token", `String token) ]
        when supported_host host && hex64 revision ->
          (match account_of_json account with
          | None -> error 400 "invalid_fields"
          | Some account ->
              let result = if host = "github.com" then
                  if not (Forge_watch_credentials.github_pat token) then Error Forge_watch_credentials.Github_token_rejected
                  else b.credentials.renew ~account ~revision (Forge_watch_credentials.Replace_github token)
                else b.credentials.replace_gitlab ~account ~revision ~token in
              (match result with
              | Ok () -> ok []
              | Error fault ->
                  let status, code = Forge_watch_credentials.response_error fault in error status code))
      | _ -> error 400 "invalid_fields")

let set_policy b owner ctx =
  owner_json_post owner ctx ~cap:4096 (fun fields ->
      match List.sort compare fields with
      | [ ("account", account); ("automatic", `Bool automatic); ("host", `String host) ]
        when supported_host host ->
          (match account_of_json account with
          | Some selected when has_account b host selected ->
              let account = { Forge_watch_settings.host;
                alias = Option.map Api.account_name selected } in
              (match Forge_watch_settings.set_policy b.settings ~account ~automatic with
              | Ok () -> ok [] | Error `Invalid -> error 400 "invalid_fields"
              | Error `Unavailable -> error 503 "unavailable")
          | _ -> error 409 "account_unavailable")
      | _ -> error 400 "invalid_fields")

let[@warning "-4"] set_project_account b owner ctx =
  owner_json_post owner ctx ~cap:8192 (fun fields ->
      match List.sort compare fields with
      | [ ("host", `String host); ("project_id", `String project_id);
          ("selection", `Assoc selection) ]
        when supported_host host ->
          let mode = List.assoc_opt "mode" selection in
          let selected = match mode, List.assoc_opt "account" selection,
              List.sort compare (List.map fst selection) with
            | Some (`String "inherit"), None, [ "mode" ] -> Some Forge_watch_settings.Inherit
            | Some (`String "account"), Some value, [ "account"; "mode" ] ->
                Option.map (fun alias -> Forge_watch_settings.Explicit
                    { Forge_watch_settings.host; alias = Option.map Api.account_name alias })
                  (account_of_json value)
            | _ -> None
          in
          (match selected, project_detail b project_id with
          | Some selection, Some actual_host when actual_host = host ->
              (match selection with
              | Forge_watch_settings.Inherit ->
                  (match Forge_watch_settings.set_project b.settings ~project_id ~host selection with
                  | Ok () -> ok [] | Error `Invalid -> error 400 "invalid_fields"
                  | Error `Unavailable -> error 503 "unavailable")
              | Forge_watch_settings.Explicit account ->
                  let selected = Option.map (fun alias -> Option.get (Api.account alias)) account.alias in
                  if not (has_account b host selected) then error 409 "account_unavailable"
                  else (match Forge_watch_settings.set_project b.settings ~project_id ~host selection with
                    | Ok () -> ok [] | Error `Invalid -> error 400 "invalid_fields"
                    | Error `Unavailable -> error 503 "unavailable")
              )
          | Some Forge_watch_settings.Inherit, None -> error 409 "project_host_unavailable"
          | Some _, None -> error 404 "project_unavailable"
          | Some _, Some _ -> error 409 "project_host_mismatch"
          | None, _ -> error 400 "invalid_fields")
      | _ -> error 400 "invalid_fields")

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
    Route_handler.Native
      (Route_registry.get_api_forge_watch_configuration, configuration backend);
    Route_handler.Native
      (Route_registry.post_api_forge_watch_accounts, add_account backend);
    Route_handler.Native
      (Route_registry.post_api_forge_watch_credentials_replace, replace_credential backend);
    Route_handler.Native
      (Route_registry.post_api_forge_watch_accounts_default, set_default backend);
    Route_handler.Native
      (Route_registry.post_api_forge_watch_accounts_policy, set_policy backend);
    Route_handler.Native
      (Route_registry.post_api_forge_watch_projects_account, set_project_account backend);
  ]
