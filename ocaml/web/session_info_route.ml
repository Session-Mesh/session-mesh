(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Info = Mesh_connector_host.Session_info
module Identity = Mesh_mail_ids.Identity
module Name = Mesh_mail_ids.Name
module Stamp = Mesh_mail_ids.Stamp
module Json = Mesh_project_reads.Pyjson

type session = {
  name : Name.t;
  created : Stamp.t;
  agent : string option;
  mail_identity : Identity.t option;
}

let target_request request =
  let query = Py_request.query request in
  match List.sort compare (Py_request.query_keys query) with
  | [ "created"; "session" ] -> (
      match Option.bind (Py_request.query_get query "session") Name.of_string,
            Option.bind (Py_request.query_get query "created")
              (fun text -> Option.bind (Py_request.py_float text) Stamp.of_float) with
      | Some name, Some created -> Some (name, created)
      | _ -> None)
  | _ -> None

let lookup host (name, created) =
  let unique_fields = function
    | `Assoc fields ->
        let keys = List.map fst fields in
        List.length keys = List.length (List.sort_uniq compare keys)
    | _ -> false
  in
  let valid_row row =
    G4_routes.valid_item row && unique_fields row
    && Option.fold ~none:false ~some:unique_fields (Json.get row "meta")
  in
  let same_name row = Json.get row "name" = Some (`String (Name.to_string name)) in
  let identify listing row =
    match Option.bind (Json.get row "created") Stamp.of_json with
    | Some current when Stamp.equal current created -> (
        let meta = Option.get (Json.get row "meta") in
        let agent =
          match Json.get meta "known_agent" with
          | Some value when Json.truthy value -> Some value
          | _ -> Json.get meta "agent"
        in
        let session agent =
          let mail_identity =
            match G4_routes.mail_live listing with
            | Ok recipients ->
                List.find_map (fun item ->
                    match G4_routes.identity_json item with
                    | Some identity when Name.equal identity.name name
                        && Stamp.equal identity.created current -> Some identity
                    | _ -> None)
                  recipients
            | Error () | (exception Invalid_argument _) -> None
          in
          Ok { name; created = current; agent; mail_identity }
        in
        match agent with
        | None | Some `Null -> session None
        | Some (`String agent) when agent <> "" -> session (Some agent)
        | Some _ -> Error (503, "session_unavailable"))
    | _ -> Error (409, "session_changed")
  in
  match host (`Assoc [ ("op", `String "list") ]) with
  | Host_request.Reply ((`List rows) as listing) when List.for_all valid_row rows -> (
      match List.filter same_name rows with
      | [ row ] -> identify listing row
      | [] -> Error (404, "session_unavailable")
      | _ -> Error (409, "session_changed"))
  | Reply _ | Refused _ | Refused_not_text | Unreachable ->
      Error (503, "session_unavailable")

(* Optional watch fields only when set:
   the rows of other connectors keep their keys *)
let row_json (row : Info.row) =
  `Assoc ([ ("label", `String row.label); ("url", `String row.url) ]
    @ Option.to_list (Option.map (fun title -> ("tooltip", `String title)) row.tooltip)
    @ Option.to_list (Option.map (fun id -> ("revoke", `String id)) row.revoke)
    @ Option.to_list (Option.map (fun id -> ("resume", `String id)) row.resume)
    @ (if row.automatic then [ ("automatic", `Bool true) ] else [])
    @ (match row.account with None -> [] | Some account -> [ ("account", `String account) ])
    @ (if row.not_watching_yet then [ ("notWatchingYet", `Bool true) ] else [])
    @ (if row.limit_reached then [ ("limitReached", `Bool true) ] else [])
    @ if row.restart_pending then [ ("restartPending", `Bool true) ] else [])

let answer status payload =
  Json_api.json_response ~cache_control:"no-store" status
    (Yojson.Safe.to_string (`Assoc payload))

let error (status, code) = answer status [ ("error", `String code) ]
let rows value = answer 200 [ ("rows", `List (List.map row_json value)) ]

let handle ~host providers _owner (ctx : Route_handler.context) =
  let reply =
    match target_request ctx.request with
    | None -> error (400, "invalid_session")
    | Some target -> (
        match lookup host target with
        | Error failure -> error failure
        | Ok session ->
            let contributions = Info.prepare providers session in
            match lookup host target with
            | Ok latest when session.agent = latest.agent ->
                rows (Info.rows contributions latest)
            | Ok _ -> error (409, "session_changed")
            | Error failure -> error failure)
  in
  Json_api.respond reply

let route ~host providers =
  Route_handler.Native (Route_registry.get_api_session_info, handle ~host providers)
