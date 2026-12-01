(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module W = Mesh_webpush.Webpush
module Pyjson = Mesh_project_reads.Pyjson


let respond = Json_api.respond
let json_reply value = Json_api.json_response 200 (Pyjson.dumps_default value)
let field fields key = Option.value ~default:`Null (List.assoc_opt key fields)

(* BODY_MAX: the server's client_max_size *)
let body_max = 1 lsl 20

(* json_object *)
let json_object (ctx : Route_handler.context) k =
  match Json_api.read_body ~cap:body_max ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body when Json_api.over ~cap:body_max body ->
      respond
        (Json_api.error ~request:ctx.request
           (Json_api.Entity_too_large { max_size = body_max }))
  | Ok body -> (
      match Json_api.decode_object ~max_bytes:body_max body.bytes with
      | Error `Invalid -> respond (Json_api.text 400 "JSON object expected")
      | Ok fields -> k fields)

(* str(body.get("endpoint") or ""): only a string can name a stored endpoint *)
let endpoint fields =
  match field fields "endpoint" with `String s -> s | _ -> ""

let key owner _proof (_ : Route_handler.context) =
  respond
  @@
  if not (Push_owner.available owner) then json_reply (`Assoc [ ("available", `Bool false) ])
  else
    match Push_owner.public_key owner with
    | Ok key -> json_reply (`Assoc [ ("available", `Bool true); ("key", `String key) ])
    | Error `Unreadable_key -> json_reply (`Assoc [ ("available", `Bool false) ])

let subscribe owner _proof (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  respond
  @@
  if not (Push_owner.available owner) then
    Json_api.text 503 "Push unavailable (Python cryptography package missing)"
  else
    match W.Subscription.parse (field fields "subscription") with
    | Error e -> Json_api.text 400 (W.Subscription.error_message e)
    | Ok sub -> (
        match Push_owner.public_key owner with
        | Error `Unreadable_key -> Json_api.text 503 "Unreadable VAPID key: unreadable key"
        | Ok _ -> (
            let detail =
              match field fields "detail" with
              | `Null -> Ok None
              | `Bool b -> Ok (Some b)
              | _ -> Error ()
            in
            match detail with
            | Error () -> Json_api.text 400 "detail: boolean expected"
            | Ok detail ->
                let stored = Push_owner.add owner sub ~detail in
                let sent =
                  if Pyjson.truthy (field fields "test") then
                    `Int (Push_owner.send_test owner sub)
                  else `Null
                in
                json_reply
                  (`Assoc
                     [ ("ok", `Bool true); ("sent", sent); ("detail", `Bool stored) ])))

let detail owner _proof (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  respond
  @@
  match field fields "detail" with
  | `Bool detail ->
      if Push_owner.set_detail owner (endpoint fields) detail then
        json_reply (`Assoc [ ("ok", `Bool true); ("detail", `Bool detail) ])
      else Json_api.text 404 "Device not subscribed"
  | _ -> Json_api.text 400 "detail: boolean expected"

let unsubscribe owner _proof (ctx : Route_handler.context) =
  json_object ctx @@ fun fields ->
  let removed = Push_owner.remove owner (endpoint fields) in
  respond (json_reply (`Assoc [ ("ok", `Bool true); ("removed", `Bool removed) ]))

type act_backend = {
  mesh : unit -> Yojson.Safe.t list option;
  type_into : name:string -> string -> (unit, string) result;
  log : string -> unit;
}

let act ?backend owner _proof (ctx : Route_handler.context) =
  if not (Push_owner.answer_buttons owner) then
    respond
      (Json_api.text 403
         "Answer buttons disabled: the owner enables them with \
          MESH_ANSWER_BUTTONS=1 in the server environment")
  else
    json_object ctx @@ fun fields ->
    let token = match field fields "token" with `String s -> s | _ -> "" in
    respond
    @@
    match Push_owner.redeem owner ~token ~action:(field fields "action") with
    | Error refusal ->
        Json_api.text (W.Actions.status refusal) (W.Actions.message refusal)
    | Ok (entry, index) -> (
        let not_waiting =
          Json_api.text (W.Actions.status W.Actions.Not_waiting)
            (W.Actions.message W.Actions.Not_waiting)
        in
        match backend with
        | None ->
            (* no listing to check the session against: never type *)
            not_waiting
        | Some backend -> (
            match backend.mesh () with
            | None -> Json_api.error ~request:ctx.request Json_api.Internal_server_error
            | Some mesh -> (
                match W.Actions.confirm entry mesh with
                | Error refusal ->
                    Json_api.text (W.Actions.status refusal) (W.Actions.message refusal)
                | Ok () -> (
                    match
                      backend.type_into ~name:entry.id (string_of_int (index + 1))
                    with
                    | Error text -> Json_api.text 503 ("Session unreachable: " ^ text)
                    | Ok () ->
                        let choice = List.nth entry.choices index in
                        backend.log
                          (Printf.sprintf "push: answered %s with choice %d (%s)" entry.id
                             (index + 1)
                             (match choice with `String s -> s | v -> Pyjson.dumps_default v));
                        json_reply (`Assoc [ ("ok", `Bool true); ("choice", choice) ])))))

let routes ?act:backend owner =
  Route_handler.
    [
      Native (Route_registry.get_api_push_key, key owner);
      Native (Route_registry.post_api_push_subscribe, subscribe owner);
      Native (Route_registry.post_api_push_unsubscribe, unsubscribe owner);
      Native (Route_registry.post_api_push_detail, detail owner);
      Native (Route_registry.post_api_push_act, act ?backend owner);
    ]
