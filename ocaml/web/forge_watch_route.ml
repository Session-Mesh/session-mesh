(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Watch = Mesh_watch_dispatch
module Store = Mesh_watch_store

type backend = {
  identity : G4_routes.backends;
  store : Store.t;
  hooks : Watch.hooks;
  notice_consent : recipient:Mesh_mail_ids.Identity.t -> binding:string -> bool option;
  available : Mesh_mail_ids.Identity.t -> bool;
  session_info : Session_info_route.session Mesh_connector_host.Session_info.provider;
  wake : Mail_wake.t option;
}

let error status code =
  Json_api.json_response ~cache_control:"no-store" status
    (Yojson.Safe.to_string (`Assoc [ ("ok", `Bool false); ("error", `String code) ]))

let ok fields =
  Json_api.json_response ~cache_control:"no-store" 200
    (Yojson.Safe.to_string (`Assoc (("ok", `Bool true) :: fields)))

let storage_error = function
  | Store.Invalid -> error 400 "invalid_fields"
  | Limit -> error 409 "limit"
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

let allowed_bindings b ~recipient =
  let select (sub : Store.subscription) =
    if Mesh_mail_ids.Identity.equal sub.recipient recipient
       && b.notice_consent ~recipient ~binding:sub.binding <> Some false
    then Some sub.binding else None
  in
  b.identity.blocking (fun () -> Store.subscriptions b.store)
  |> Result.map (List.filter_map select)

let reply b ~recipient fields =
  match List.sort compare fields with
  | [ ("op", `String "status") ] ->
      ok [ ("available", `Bool (b.available recipient)) ]
  | [ ("op", `String "register"); ("request", `String binding) ]
    when String.length binding > 0 && String.length binding <= 1024 -> (
      match Watch.register b.hooks b.store ~recipient ~binding with
      | Ok watch -> (
          let decision =
            match b.notice_consent ~recipient ~binding with
            | None -> Ok ()
            | Some allow ->
                mutate b (fun () -> Store.decide_notices b.store watch ~allow)
          in
          match decision with
          | Ok () -> ok [ ("watch_id", `String (Store.id watch)) ]
          | Error e -> storage_error e)
      | Error e -> failure e)
  | [ ("op", `String "inbox") ] -> (
      let ( let* ) = Result.bind in
      let result =
        let* bindings = allowed_bindings b ~recipient in
        b.identity.blocking (fun () -> Store.notices_with_binding b.store ~recipient ~bindings)
      in
      match result with
      | Ok notices ->
          let message (binding, (d : Store.delivery)) =
            match b.notice_consent ~recipient ~binding with
            | Some false -> None
            | Some true | None ->
                Some (`Assoc [ ("delivery_id", `String d.id); ("text", `String d.event.text) ])
          in
          ok [ ("messages", `List (List.filter_map message notices)) ]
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

let handle b agent (ctx : Route_handler.context) =
  let cap = 4096 in
  if not (Py_request.query_empty (Py_request.query ctx.request)) then
    Json_api.respond (error 400 "invalid_fields")
  else
    match Json_api.read_body ~cap ctx.body with
    | Error `Unreadable -> Json_api.unreadable
    | Ok body when Json_api.over ~cap body -> Json_api.respond (error 413 "too_large")
    | Ok body ->
        let result =
          match Json_api.decode_object ~max_bytes:cap body.bytes with
          | Error `Invalid -> error 400 "invalid_fields"
          | Ok fields -> (
              match G4_routes.context b.identity agent ctx with
              | Error response -> response
              | Ok (identity, _) -> (
                  match G4_routes.identity_json identity with
                  | None -> error 403 "denied"
                  | Some recipient -> reply b ~recipient fields))
        in
        Json_api.respond result

let route backend =
  Route_handler.Native (Route_registry.post_api_forge_watch_self, handle backend)
