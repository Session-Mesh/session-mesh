(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = Lx_protocol

let body_max = 16 * 1024

let json status value =
  Json_api.respond
    (Json_api.json_response ~cache_control:"no-store" status
       (Yojson.Safe.to_string value))

let failure status message = json status (`Assoc [ ("error", `String message) ])
let done_ = json 200 (`Assoc [ ("ok", `Bool true) ])
let disabled = failure 404 "the local extension is not enabled"

let first_header (request : Http.Request.t) name =
  match Http.Header.get_multi (Http.Request.headers request) name with
  | v :: _ -> Some v
  | [] -> None

let json_content_type = function
  | None -> false
  | Some value ->
      let media =
        match String.index_opt value ';' with
        | Some i -> String.sub value 0 i
        | None -> value
      in
      String.lowercase_ascii (String.trim media) = "application/json"

(* A POST of the page: same origin, and a JSON object of at most 16 KiB. *)
let post ~proxy_trust current (proof : Auth.browser_owner Auth.request)
    (ctx : Route_handler.context) k =
  let same_origin = Origin.same_origin proxy_trust (Auth.view proof) in
  let site_ok =
    match first_header ctx.request "sec-fetch-site" with
    | None | Some "same-origin" | Some "none" -> true
    | Some _ -> false
  in
  if not (same_origin && site_ok) then failure 403 "cross-origin request refused"
  else if not (json_content_type (first_header ctx.request "content-type")) then
    failure 415 "a JSON body is expected"
  else
    match current () with
    | None -> disabled
    | Some server -> (
        match Json_api.read_body ~cap:body_max ctx.body with
        | Error `Unreadable -> Json_api.unreadable
        | Ok body when Json_api.over ~cap:body_max body ->
            failure 413 "the body is over 16 KiB"
        | Ok body -> (
            match Json_api.decode_object ~max_bytes:body_max body.bytes with
            | Error `Invalid -> failure 400 "a JSON object is expected"
            | Ok fields -> k server fields))

let exactly fields keys =
  List.sort compare (List.map fst fields) = List.sort compare keys

let text = function `String s -> Some s | _ -> None

let state current _proof (_ : Route_handler.context) =
  match current () with
  | None -> json 200 (`Assoc [ ("enabled", `Bool false) ])
  | Some server -> json 200 (Lx_server.state_json server)

let pairing ~proxy_trust current proof ctx =
  post ~proxy_trust current proof ctx @@ fun server fields ->
  match (exactly fields [ "code"; "approve" ], List.assoc_opt "code" fields, List.assoc_opt "approve" fields) with
  | true, Some (`String code), Some (`Bool approve) -> (
      match Lx_server.decide server ~code ~approve with
      | Ok () -> done_
      | Error `Not_found -> failure 404 "no such pairing request"
      | Error `Gone -> failure 404 "the requesting program is gone"
      | Error `Limit -> failure 409 "too many paired clients"
      | Error `Unavailable -> failure 503 "the sign-in could not be checked"
      | Error (`Failed _) -> failure 500 "the local clients could not be saved")
  | _ -> failure 400 "expected {code, approve}"

let session_of = function
  | `Assoc s when exactly s [ "name"; "created" ] -> (
      match (List.assoc "name" s, List.assoc "created" s) with
      | `String name, `Float created -> Some { P.name; created }
      | `String name, `Int created -> Some { P.name; created = float_of_int created }
      | _ -> None)
  | _ -> None

let rights_of = function
  | `List items ->
      List.fold_right
        (fun item acc ->
          match (acc, item) with
          | Some acc, `String r -> (
              match P.right_of_string r with
              | Some r when not (List.mem r acc) -> Some (r :: acc)
              | Some _ | None -> None)
          | _ -> None)
        items (Some [])
  | _ -> None

let grant ~proxy_trust current proof ctx =
  post ~proxy_trust current proof ctx @@ fun server fields ->
  let field k = List.assoc_opt k fields in
  match
    ( exactly fields [ "client_id"; "session"; "rights" ]
      || exactly fields [ "client_id"; "session"; "rights"; "expected_rights" ],
      Option.bind (field "client_id") text,
      Option.bind (field "session") session_of,
      Option.bind (field "rights") rights_of,
      (match field "expected_rights" with None -> Some None | Some v -> Option.map Option.some (rights_of v)) )
  with
  | true, Some client_id, Some session, Some rights, Some expected_rights -> (
      match Lx_server.set_grant ?expected_rights server ~client_id session rights with
      | Error `Changed -> failure 409 "grant changed"
      | Ok () -> done_
      | Error `Not_found -> failure 404 "no such client or live session"
      | Error `Invalid -> failure 400 "invalid session or rights"
      | Error `Output_without_list -> failure 400 "output needs list"
      | Error `Replay_without_output -> failure 400 "replay needs output"
      | Error `Input_without_list -> failure 400 "input needs list"
      | Error `Resize_without_list -> failure 400 "resize needs list"
      | Error `Limit -> failure 409 "too many grants for this client"
      | Error `Unavailable -> failure 503 "the PTY host is not available"
      | Error (`Failed _) -> failure 500 "the local clients could not be saved")
  | _ -> failure 400 "expected {client_id, session: {name, created}, rights}"

let unpair ~proxy_trust current proof ctx =
  post ~proxy_trust current proof ctx @@ fun server fields ->
  match (exactly fields [ "client_id" ], Option.bind (List.assoc_opt "client_id" fields) text) with
  | true, Some client_id -> (
      match Lx_server.unpair server ~client_id with
      | Ok () -> done_
      | Error `Not_found -> failure 404 "no such client"
      | Error (`Failed _) -> failure 500 "the local clients could not be saved")
  | _ -> failure 400 "expected {client_id}"

let routes ~proxy_trust current =
  Route_handler.
    [
      Native (Route_registry.get_api_local_clients, state current);
      Native (Route_registry.post_api_local_clients_pairing, pairing ~proxy_trust current);
      Native (Route_registry.post_api_local_clients_grant, grant ~proxy_trust current);
      Native (Route_registry.post_api_local_clients_unpair, unpair ~proxy_trust current);
    ]
