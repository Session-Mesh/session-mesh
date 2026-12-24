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
  publish_settings : Yojson.Safe.t -> unit;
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

let supported_hosts = [ "github.com"; "gitlab.com" ]
let supported_host host = List.mem host supported_hosts

let with_configured_policy b ~account host f =
  if not (supported_host host) then f None
  else Forge_watch_settings.with_policy b.settings
      ~account:{ Forge_watch_settings.host; alias = Option.map Api.account_name account }
      (function Some policy -> f policy | None -> f (Some false))

let legacy_policy b ~account host = account = None && b.auto_approve host

let auto_follow b ~account host =
  with_configured_policy b ~account host
    (Option.value ~default:(legacy_policy b ~account host))

let repository_identity = function
  | `String text when String.length text <= 4096 ->
      (try
         let uri = Uri.of_string text in
         match Uri.scheme uri, Uri.host uri with
         | Some scheme, Some host
           when String.lowercase_ascii scheme = "https" && String.lowercase_ascii host = host
                && Uri.userinfo uri = None && Uri.port uri = None
                && Uri.verbatim_query uri = None && Uri.fragment uri = None
                && not (String.contains text '?') && not (String.contains text '#')
                && supported_host host ->
             let path = Uri.path uri in
             let path = if String.ends_with ~suffix:"/" path then
                 String.sub path 0 (String.length path - 1) else path in
             let path = if String.ends_with ~suffix:".git" path then
                 String.sub path 0 (String.length path - 4) else path in
             if String.starts_with ~prefix:"/" path && String.length path > 1 then
               let repo = String.sub path 1 (String.length path - 1) in
               Some (host, repo)
             else None
         | _ -> None
       with Invalid_argument _ -> None)
  | _ -> None

module Native = Mesh_project_reads.Project_native

let native_header op fields =
  List.assoc_opt "kind" fields = Some (`String "mesh-project-reply")
  && List.assoc_opt "version" fields = Some (`Int 1)
  && List.assoc_opt "op" fields = Some (`String op)

let snapshot fields =
  let get key = Option.value ~default:`Null (List.assoc_opt key fields) in
  match Native.Boot.of_json (get "boot"), Native.Revision.of_json (get "revision"),
        Native.Identifier.of_json (get "machine_id") with
  | Some boot, Some revision, Some machine -> Some (boot, revision, machine)
  | _ -> None

let valid_title title =
  let rec loop offset units =
    if units > 240 then false
    else if offset = String.length title then units > 0
    else
      let decoded = String.get_utf_8_uchar title offset in
      let value = Uchar.to_int (Uchar.utf_decode_uchar decoded) in
      Uchar.utf_decode_is_valid decoded
      && (value >= 32 && value <> 127 || List.mem value [9; 10; 13])
      && loop (offset + Uchar.utf_decode_length decoded) (units + if value > 65535 then 2 else 1)
  in
  loop 0 0

let read_project b id =
  match b.identity.host (`Assoc [ ("op", `String "project_read");
      ("version", `Int 1); ("project_id", `String id) ]) with
  | Host_request.Reply (`Assoc fields) -> (
      match List.assoc_opt "status" fields, List.assoc_opt "project" fields with
      | Some (`String "ok"), Some (`Assoc project)
        when native_header "project_read" fields && Option.is_some (snapshot fields)
          && List.assoc_opt "id" project = Some (`String id) -> Some (fields, project)
      | _ -> None)
  | Host_request.Reply _ | Host_request.Refused _ | Host_request.Refused_not_text
  | Host_request.Unreachable -> None

let project_repository project =
  match List.assoc_opt "repository" project with
  | Some (`Assoc repository) -> Option.bind (List.assoc_opt "url" repository) repository_identity
  | _ -> None

let project_detail b id =
  Option.bind (read_project b id) (fun (_, project) ->
      Option.map fst (project_repository project))

let read_project_ids b =
  match b.identity.host (`Assoc [ ("op", `String "project_list"); ("version", `Int 1) ]) with
  | Host_request.Reply (`Assoc fields) -> (
      match List.assoc_opt "status" fields, List.assoc_opt "projects" fields with
      | Some (`String "uninitialized"), Some (`List [])
        when native_header "project_list" fields &&
          List.assoc_opt "complete" fields = Some (`Bool true) &&
          List.assoc_opt "total" fields = Some (`Int 0) -> Some (None, [])
      | Some (`String "ok"), Some (`List projects)
        when native_header "project_list" fields && Option.is_some (snapshot fields)
          && List.length projects <= 100 && List.assoc_opt "complete" fields = Some (`Bool true)
          && List.assoc_opt "total" fields = Some (`Int (List.length projects)) ->
          let rows = List.filter_map (function
              | `Assoc row -> (
                  match List.assoc_opt "id" row, List.assoc_opt "title" row with
                  | Some (`String id), Some (`String title)
                    when Option.is_some (Native.Identifier.of_string id) && valid_title title -> Some (id, title)
                  | _ -> None)
              | _ -> None) projects in
          if List.length rows = List.length projects &&
             List.length rows = List.length (List.sort_uniq String.compare (List.map fst rows))
          then Some (snapshot fields, rows) else None
      | _ -> None)
  | Host_request.Reply _ | Host_request.Refused _ | Host_request.Refused_not_text
  | Host_request.Unreachable -> None

let member_of_project (recipient : Mesh_mail_ids.Identity.t) fields project =
  let matches = function
    | `Assoc row ->
        let creation = match List.assoc_opt "created" row with
          | Some (`Int n) -> Some (float_of_int n)
          | Some (`Float n) -> Some n | _ -> None in
        let local = match List.assoc_opt "machine_id" row with
          | None -> true
          | Some machine -> Some machine = List.assoc_opt "machine_id" fields in
        local && List.assoc_opt "name" row = Some (`String (Mesh_mail_ids.Name.to_string recipient.name))
        && creation = Some (Mesh_mail_ids.Stamp.to_float recipient.created)
    | _ -> false in
  let omitted = match List.assoc_opt "omitted_fields" fields with
    | Some (`List rows) -> List.mem (`String "sessions") rows
    | _ -> false in
  if omitted then None
  else match List.assoc_opt "sessions" project with
  | Some (`List rows) -> Some (List.exists matches rows)
  | _ -> None

(* Repository equality identifies the project. If several projects share a
   repository, a unique live session membership disambiguates them. Never
   silently fall through to a different account after an ambiguous choice. *)
let resolve_default b ~recipient (request : Forge_watch_provider.request) =
  let alias (account : Forge_watch_settings.account) = Option.bind account.alias Api.account in
  if not (supported_host request.host) then Ok None
  else match Forge_watch_settings.routing b.settings ~host:request.host with
    | None -> Error ()
    | Some (default, []) -> Ok (Option.bind default alias)
    | Some (default, overrides) ->
        let _, repository, _ = Mesh_forge_reads.parts request.target in
        let same_repo (host, path) = host = request.host &&
          (if host = "github.com" then String.lowercase_ascii path = String.lowercase_ascii repository
           else path = repository) in
        let rec candidates expected acc = function
          | [] -> Ok acc
          | (id, _) :: rest -> (
              match read_project b id with
              | None -> Error ()
              | Some (fields, _) when snapshot fields <> expected -> Error ()
              | Some (fields, project) ->
                  let omitted = match List.assoc_opt "omitted_fields" fields with
                    | Some (`List rows) -> List.mem (`String "repository") rows
                    | _ -> false in
                  if omitted then Error ()
                  else if Option.fold ~none:false ~some:same_repo (project_repository project) then
                    candidates expected ((id, member_of_project recipient fields project) :: acc) rest
                  else candidates expected acc rest) in
        match read_project_ids b with
        | None -> Error ()
        | Some (expected, projects) -> (
            match candidates expected [] projects with
            | Error () -> Error ()
            | Ok _ when read_project_ids b <> Some (expected, projects) -> Error ()
            | Ok rows ->
                let selected = match rows with
                  | [] -> Ok None
                  | [ (id, _) ] -> Ok (Some id)
                  | _ when List.exists (fun (_, member) -> Option.is_none member) rows -> Error ()
                  | _ -> (match List.filter (fun (_, member) -> member = Some true) rows with
                      | [ (id, _) ] -> Ok (Some id)
                      | _ -> Error ()) in
                Result.map (fun id ->
                    let override = Option.bind id (fun id -> List.assoc_opt id overrides) in
                    Option.bind (Option.fold ~none:default ~some:Option.some override) alias) selected)

(* Validate and canonicalize, check that the host has a credential file (not
   read here), then the pair's row: nothing reaches the forge before a grant. *)
let register b ~recipient ~account text =
  match Forge_watch_provider.canonical text with
  | None -> refusal Api.Invalid_request
  | Some request -> (
      let default_request = account = None in
      let selected = match account with
        | Some _ -> Ok account
        | None -> (
            match b.identity.blocking (fun () -> Store.default_binding b.store ~recipient ~url:request.binding) with
            | Error e -> Error (storage_error e)
            | Ok (Some binding) -> (
                match Forge_watch_provider.selection binding with
                | Some (previous, account) when previous.binding = request.binding -> Ok account
                | _ -> Error (storage_error Store.Storage))
            | Ok None -> Result.map_error (fun () -> refusal Api.Forge_unconfigured)
                (resolve_default b ~recipient request)) in
      match selected with
      | Error response -> response
      | Ok account when not (b.credential ~account request.host) -> refusal Api.Forge_unconfigured
      | Ok account ->
      let binding = Forge_watch_provider.binding request account in
      let result = with_configured_policy b ~account request.host (fun policy ->
          let auto = Option.value ~default:(legacy_policy b ~account request.host) policy in
          let register = if default_request then
              Store.request_default ~url:request.binding ~auto_pending:(policy = None)
            else if policy = None then Store.request else Store.request_configured in
          mutate b (fun () ->
              register b.store ~recipient ~binding ~auto ~now:(b.now ()))) in
      match result with
      | Error e -> storage_error e
      | Ok (Store.Awaiting_owner grant) ->
          reply_json Api.pending_status (Api.pending grant.request_id)
      | Ok Store.Refused -> refusal Api.Refused
      | Ok (Store.Allowed grant) -> (
          b.connect grant;
          match watch b ~recipient ~binding with
          | Ok watch -> ok [ ("watch_id", `String (Store.id watch)) ]
          | Error e -> failure e))

let unregister b ~recipient text =
  match Forge_watch_provider.canonical text with
  | None -> refusal Api.Invalid_request
  | Some request -> (
      match mutate b (fun () -> Store.unregister b.store ~recipient ~url:request.binding) with
      | Error e -> storage_error e
      | Ok removed ->
          List.iter b.disconnect removed;
          ok [ ("unregistered", `Int (List.length removed)) ])

let reply b ~recipient fields =
  match List.sort compare fields with
  | [ ("op", `String "status") ] -> ok [ ("available", `Bool true) ]
  | [ ("op", `String "unregister"); ("request", `String text) ] ->
      unregister b ~recipient text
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

let settings_json b configured_automatic =
  `Assoc [ ("enabled", `Bool true); ("autoApprove", `Bool (b.auto_approve_on || configured_automatic)) ]

let settings b = settings_json b (Forge_watch_settings.any_automatic b.settings)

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

let account_referenced b host account =
  let settings_account = { Forge_watch_settings.host; alias = Option.map Api.account_name account } in
  match Forge_watch_settings.references b.settings ~account:settings_account with
  | None -> Error Store.Storage
  | Some true -> Ok true
  | Some false ->
      b.identity.blocking (fun () -> Store.bindings b.store)
      |> Result.map (List.exists (fun binding ->
          match Forge_watch_provider.selection binding with
          | Some (request, selected) -> request.host = host && selected = account
          | None -> false))

let configuration b _owner (ctx : Route_handler.context) =
  let account_json (row : Forge_watch_credentials.selection) =
    let account = { Forge_watch_settings.host = Forge_watch_credentials.host_name row.host;
                    alias = Option.map Api.account_name row.account } in
    let automatic = auto_follow b ~account:row.account account.host in
    let gitlab = if row.host <> Forge_watch_credentials.Gitlab then `Null else
      match b.credentials.inspect_gitlab ~account:row.account ~revision:row.revision with
      | None -> `Assoc [ ("available", `Bool false) ]
      | Some metadata ->
          let due = match metadata.expires_at with
            | None -> None
            | Some _ when not metadata.active || metadata.self_rotate -> None
            | Some date -> Forge_watch_expiry.due ~now:(b.now ()) ~expiry_date:date in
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
    | Some rows -> List.map (fun host ->
        let account = Option.join (List.assoc_opt host rows) in
        `Assoc [ ("host", `String host); ("account", Option.fold ~none:`Null
          ~some:(fun account -> Option.fold ~none:`Null ~some:(fun a -> `String a)
            account.Forge_watch_settings.alias) account) ]) supported_hosts
  in
  let projects = match read_project_ids b with
    | None -> []
    | Some (expected, projects) ->
      let rows = projects |> List.filter_map (fun (id, title) ->
      match read_project b id with
      | Some (fields, project) when snapshot fields = expected ->
          Option.map (fun (host, _) ->
          let selected = Forge_watch_settings.project b.settings ~project_id:id ~host in
          `Assoc [ ("id", `String id); ("title", `String title); ("host", `String host);
            ("selection", (match selected with
              | Some Forge_watch_settings.Inherit | None -> `Assoc [ ("mode", `String "inherit") ]
              | Some (Forge_watch_settings.Explicit account) ->
                  `Assoc [ ("mode", `String "account"); ("account", Option.fold ~none:`Null
                    ~some:(fun alias -> `String alias) account.alias) ])) ]) (project_repository project)
      | _ -> None) in
      if read_project_ids b = Some (expected, projects) then rows else []
  in
  let response =
    if not (Py_request.query_empty (Py_request.query ctx.request)) then error 400 "invalid_fields"
    else reply_json 200 (`Assoc [
      ("hosts", `List (List.map (fun host -> `String host) supported_hosts));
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
          | Some selected when has_account b host selected ->
              let selected = Option.map (fun a -> { Forge_watch_settings.host; alias = Some (Api.account_name a) }) selected in
              (match Forge_watch_settings.set_default b.settings ~host ~account:selected with
              | Ok () -> ok [] | Error `Invalid -> error 400 "invalid_fields"
              | Error `Unavailable -> error 503 "unavailable"
              | Error `Durability_unknown -> error 503 "settings_durability_unknown")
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
              (* The path may be absent, but its identity can still authorize
                 an existing grant or be selected by a project. Require
                 recovery of that credential before its principal can change. *)
              (match account_referenced b host account with
              | Error fault -> storage_error fault
              | Ok true -> error 409 "account_exists"
              | Ok false -> match b.credentials.add ~host ~account ~token with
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
              (let on_saved configured_automatic = b.publish_settings (settings_json b configured_automatic) in
              match Forge_watch_settings.set_policy ~on_saved b.settings ~account ~automatic with
              | Ok () -> ok [] | Error `Invalid -> error 400 "invalid_fields"
              | Error `Unavailable -> error 503 "unavailable"
              | Error `Durability_unknown -> error 503 "settings_durability_unknown")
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
                  | Error `Unavailable -> error 503 "unavailable"
                  | Error `Durability_unknown -> error 503 "settings_durability_unknown")
              | Forge_watch_settings.Explicit account ->
                  let selected = Option.map (fun alias -> Option.get (Api.account alias)) account.alias in
                  if not (has_account b host selected) then error 409 "account_unavailable"
                  else (match Forge_watch_settings.set_project b.settings ~project_id ~host selection with
                    | Ok () -> ok [] | Error `Invalid -> error 400 "invalid_fields"
                    | Error `Unavailable -> error 503 "unavailable"
                    | Error `Durability_unknown -> error 503 "settings_durability_unknown")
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
