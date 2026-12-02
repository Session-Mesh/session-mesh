(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Worker = Dictation_worker
module Pyjson = Mesh_project_reads.Pyjson

type endpoint = Transfer | Worker of Worker.operation

let json status body =
  Json_api.json_response ~cache_control:"no-store" status
    (Pyjson.dumps_default body)

let fault status code message =
  json status
    (`Assoc
       [
         ( "error",
           `Assoc [ ("code", `String code); ("message", `String message) ] );
       ])

let unavailable = fault 503 "unavailable" "Dictation is unavailable."
let invalid_request = fault 400 "invalid_request" "Invalid dictation request."
let forbidden = Json_api.text 403 "403: Forbidden"

let disabled endpoint why =
  match endpoint with
  | Worker Worker.Config ->
      json 200
        (`Assoc
           [
             ("enabled", `Bool false);
             ("disabled_reason", `String (Worker.reason why));
           ])
  | Worker
      ( Worker.Lookup_request _ | Worker.Job _ | Worker.Cancel _
      | Worker.Settle _ | Worker.Prepare | Worker.Upload _ | Worker.Commit _ )
  | Transfer ->
      fault 503 "disabled" "Dictation is disabled."

let recheck auth owner =
  match Front_auth.Owner_admission.recheck { auth; request = owner } with
  | Ok _ -> true
  | Error `Revoked -> false

let authority auth worker owner expected =
  if recheck auth owner && Worker.generation worker = Some expected then Ok ()
  else Error Worker.Generation_changed

let ( let* ) = Result.bind

let public_failure status payload =
  let expected = function
    | "invalid_request" -> Some (400, "Invalid dictation request.")
    | "not_found" -> Some (404, "Dictation job not found.")
    | "session_busy" ->
        Some (409, "This session already has outstanding dictation.")
    | "stale_session" -> Some (409, "The session is no longer live.")
    | "request_conflict" -> Some (409, "The request belongs to another session.")
    | "invalid_state" -> Some (409, "Invalid dictation transition.")
    | "audio_too_large" -> Some (413, "Audio exceeds the configured limit.")
    | "unsupported_audio" -> Some (415, "Unsupported audio format.")
    | "queue_full" -> Some (429, "The dictation queue is full.")
    | "capacity_full" -> Some (429, "Dictation capacity is full.")
    | "unavailable" -> Some (503, "Dictation is unavailable.")
    | _ -> None
  in
  match payload with
  | `Assoc [ ("error", `Assoc fields) ] -> (
      match List.sort compare fields with
      | [ ("code", `String code); ("message", `String message) ]
        when expected code = Some (status, message) ->
          Ok (json status payload)
      | _ -> Error Worker.Unavailable)
  | _ -> Error Worker.Unavailable

let selected_header headers name =
  List.fold_left
    (fun selected (key, value) ->
      if String.lowercase_ascii key = name then value else selected)
    "" headers

let finite = function
  | `Int _ -> true
  | `Intlit value ->
      Option.fold ~none:false ~some:Float.is_finite (float_of_string_opt value)
  | `Float value -> Float.is_finite value
  | _ -> false

let nullable check = function `Null -> true | value -> check value
let string = function `String _ -> true | _ -> false

let one_of choices = function
  | `String value -> List.mem value choices
  | _ -> false

let uuid s =
  String.length s = 36
  && String.to_seqi s
     |> Seq.for_all (fun (i, c) ->
         if i = 8 || i = 13 || i = 18 || i = 23 then c = '-'
         else match c with '0' .. '9' | 'a' .. 'f' -> true | _ -> false)

let valid_error = function
  | `Assoc fields -> (
      match List.sort compare fields with
      | [ ("code", `String code); ("message", `String message) ] ->
          Pyjson.code_points code <= 100 && Pyjson.code_points message <= 100
      | _ -> false)
  | _ -> false

let completed_job headers = function
  | `Assoc fields -> (
      match List.sort compare fields with
      | [ ("job", (`Assoc job as payload)); ("next", `String "done") ] -> (
          match List.sort compare job with
          | [
           ("created", created);
           ("error", error);
           ("job_id", `String job);
           ("outcome", outcome);
           ("request_id", `String request);
           ("session", `String session);
           ("state", state);
           ("text", text);
          ]
            when uuid job && finite created && nullable valid_error error
                 && nullable
                      (one_of [ "submitted"; "discarded"; "inserted" ])
                      outcome
                 && request
                    = String.lowercase_ascii
                        (selected_header headers "x-mesh-request-id")
                 && session = selected_header headers "x-mesh-session"
                 && one_of
                      [
                        "queued";
                        "processing";
                        "ready";
                        "error";
                        "cancelled";
                        "settled";
                      ]
                      state
                 && nullable string text ->
              Ok (json 202 payload)
          | _ -> Error Worker.Unavailable)
      | _ -> Error Worker.Unavailable)
  | _ -> Error Worker.Unavailable

let respond_to_transfer ~exchange ~headers ~body =
  let* status, prepared = exchange Worker.Prepare None in
  if status <> 200 then public_failure status prepared
  else
    match Worker.upload_claim prepared with
    | None -> Error Worker.Unavailable
    | Some claim -> (
        let* status, uploaded = exchange (Worker.Upload claim) body in
        if status <> 200 then public_failure status uploaded
        else
          match Worker.commit_claim uploaded with
          | None -> Error Worker.Unavailable
          | Some claim ->
              let* status, committed = exchange (Worker.Commit claim) None in
              if status <> 200 then public_failure status committed
              else completed_job headers committed)

let respond_to_endpoint auth worker owner expected slot endpoint context =
  let headers = Http.Request.headers context.Route_handler.request in
  let body =
    match
      ( Http.Header.get headers "content-length",
        Http.Header.get headers "transfer-encoding" )
    with
    | (None | Some "0"), None -> None
    | _ -> Some context.body
  in
  let headers = Http.Header.to_list headers in
  let exchange operation body =
    let* () = authority auth worker owner expected in
    let answer = Worker.relay slot expected operation ~headers ~body in
    let* () = authority auth worker owner expected in
    answer
  in
  let* () = Worker.sync_principal worker expected in
  match endpoint with
  | Transfer -> respond_to_transfer ~exchange ~headers ~body
  | Worker operation ->
      let* status, payload = exchange operation body in
      Ok (json status payload)

let active auth worker owner endpoint context =
  let unauthorized () =
    Json_api.error ~request:context.Route_handler.request Json_api.Unauthorized
  in
  match Worker.generation worker with
  | None -> if recheck auth owner then unavailable else unauthorized ()
  | Some expected -> (
      let authorized = authority auth worker owner expected in
      let outcome =
        let* () = authorized in
        match
          Worker.with_slot worker (fun slot ->
              respond_to_endpoint auth worker owner expected slot endpoint
                context)
        with
        | Ok result -> result
        | Error `Busy -> Error Worker.Unavailable
      in
      match outcome with
      | Ok reply -> reply
      | Error Worker.Unavailable -> (
          match authority auth worker owner expected with
          | Ok () -> unavailable
          | Error _ -> unauthorized ())
      | Error Worker.Generation_changed -> unauthorized ())

let raw_path view =
  let target = Request_view.target view in
  let raw = Request_target.raw target in
  let path =
    match String.index_opt raw '?' with
    | None -> raw
    | Some mark -> String.sub raw 0 mark
  in
  if
    Option.value ~default:"" (Request_target.query target) <> ""
    || Request_view.has_header view "content-encoding"
    || String.exists (function '#' | '%' | '\\' -> true | _ -> false) path
  then None
  else Some path

let routes ~proxy_trust ~current =
  let route entry select =
    Route_handler.Native
      ( entry,
        fun owner context ->
          let view = Auth.view owner in
          let reply =
            if not (Origin.same_origin proxy_trust view) then forbidden
            else
              match Option.bind (raw_path view) select with
              | None -> invalid_request
              | Some endpoint -> (
                  match current () with
                  | None -> unavailable
                  | Some (auth, worker) -> (
                      match Worker.state worker with
                      | Error why -> disabled endpoint why
                      | Ok () -> active auth worker owner endpoint context))
          in
          Json_api.respond reply )
  in
  (* Dispatch already matched the path and method. The matched route supplies
     both the operation and the position of its parameter. *)
  let worker_route entry ~id_segment operation =
    route entry (fun path ->
        List.nth_opt (String.split_on_char '/' path) id_segment
        |> Option.map (fun id -> Worker (operation id)))
  in
  [
    route Route_registry.get_api_transcribe_config (fun _ ->
        Some (Worker Worker.Config));
    route Route_registry.post_api_transcribe (fun _ -> Some Transfer);
    worker_route Route_registry.get_api_transcribe_request_request_id
      ~id_segment:4 (fun id -> Worker.Lookup_request id);
    worker_route Route_registry.get_api_transcribe_job_id ~id_segment:3
      (fun id -> Worker.Job id);
    worker_route Route_registry.post_api_transcribe_job_id_cancel ~id_segment:3
      (fun id -> Worker.Cancel id);
    worker_route Route_registry.post_api_transcribe_job_id_settle ~id_segment:3
      (fun id -> Worker.Settle id);
  ]
