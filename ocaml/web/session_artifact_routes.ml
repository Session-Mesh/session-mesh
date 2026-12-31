(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module A = Mesh_session_artifacts
module Token = Session_token

let str text = `String text

let reply code fields =
  Json_api.json_response ~cache_control:"no-store" code
    (Yojson.Safe.to_string (`Assoc fields))

let error code label = reply code [ ("error", str label) ]
let unavailable = error 503 "Artifacts unavailable"
let identity name created = `Assoc [ ("name", str name); ("created", created) ]
let request op fields = `Assoc (("op", str op) :: fields)

let worker ~clock ~mgr ~conf_dir ~install_dir body =
  let getenv = Sys.getenv_opt in
  let path, args =
    match getenv "MESH_ARTIFACTS_CMD" with
    | Some path -> (path, [])
    | None ->
        let path =
          match getenv "MESH_BOARD_MCP_CMD" with
          | Some path -> path
          | None -> (
              let bundled =
                Launch_install.mesh_executable ~env:getenv
                  ~source_dir:install_dir "mesh-board-mcp"
                |> Result.to_option
              in
              match bundled with
              | Some path when Sys.file_exists path -> path
              | _ ->
                  Filename.concat install_dir
                    "ocaml/_build/default/bin/mesh_board_mcp_main.exe")
        in
        (path, [ "--artifacts-worker" ])
  in
  let for_work = A.get "op" body = str "work-tools" in
  let keys =
    if for_work then [ "HOME"; "WL_HOME"; "MESH_WORK_INSTANCE_REGISTRATION" ]
    else
      [
        "HOME";
        "MESH_NOTES_MCP_URL";
        "MESH_NOTES_TOKEN_FILE";
        "SSL_CERT_FILE";
        "SSL_CERT_DIR";
      ]
  in
  let env =
    ("MESH_CONF_DIR", conf_dir)
    :: List.filter_map
         (fun name -> Option.map (fun v -> (name, v)) (getenv name))
         keys
  in
  let timeout = if A.get "op" body = str "notes-call" then 28. else 3. in
  if Filename.is_relative path then None
  else
    let input = Yojson.Safe.to_string body ^ "\n" in
    match
      Eio.Time.with_timeout clock timeout (fun () ->
          Ok
            (Helper_process.run ~mgr ~clock ~env ~executable:path ~args
               ~stdin:(Some input) ~timeout
               (Bounded { limit = 2 * 1024 * 1024 })))
    with
    | Ok (Exited { code = 0; output }) -> (
        try
          let value = Yojson.Safe.from_string output in
          if List.mem_assoc "error" (A.fields value) then None else Some value
        with A.Invalid | Yojson.Json_error _ -> None)
    | Ok (Exited _ | No_answer) | Error `Timeout -> None

let host_sessions host =
  try
    match host (request "list" []) with
    | Host_request.Reply (`List rows)
      when List.length rows <= 2000 && List.for_all G4_routes.valid_item rows ->
        let names = List.map (A.get "name") rows in
        if List.length names = List.length (List.sort_uniq compare names) then
          Ok rows
        else Error unavailable
    | Reply _ | Refused _ | Refused_not_text | Unreachable -> Error unavailable
  with A.Invalid -> Error unavailable

let listing host name created nonce =
  let matches row =
    let meta = A.get "meta" row in
    A.get "name" row = str name
    && Py_request.number_equal (A.get "created" row) created
    && Option.fold ~none:true
         ~some:(fun nonce -> A.get "nonce" meta = str nonce)
         nonce
  in
  match host_sessions host with
  | Error error -> Error error
  | Ok rows -> (
      try
        if List.exists matches rows then Ok ()
        else Error (error 409 "Session replaced or missing")
      with A.Invalid -> Error unavailable)

let check host name created nonce =
  Result.is_ok (listing host name created (Some nonce))

let handle_list ~host ~run _owner (ctx : Route_handler.context) =
  let query = Py_request.query ctx.request in
  let result =
    match
      ( List.sort compare (Py_request.query_keys query),
        Py_request.query_get query "session",
        Option.bind (Py_request.query_get query "created") Py_request.py_float
      )
    with
    | [ "created"; "session" ], Some name, Some created
      when Float.is_finite created -> (
        match listing host name created None with
        | Error failure -> failure
        | Ok () -> (
            let result =
              run
                (request "list" [ ("session", identity name (`Float created)) ])
            in
            match (listing host name created None, result) with
            | Error failure, _ -> failure
            | Ok (), None -> unavailable
            | Ok (), Some result -> reply 200 (A.fields result)))
    | _ -> error 400 "Invalid session"
  in
  Json_api.respond result

let active_session host name created =
  match host (request "list_bound" []) with
  | Host_request.Reply (`List rows) when List.length rows <= 2000 ->
      List.exists
        (function
          | `Assoc fields ->
              List.assoc_opt "name" fields = Some (str name)
              && Option.fold ~none:false
                   ~some:(fun value -> Py_request.number_equal value created)
                   (List.assoc_opt "created" fields)
          | _ -> false)
        rows
  | Reply _ | Refused _ | Refused_not_text | Unreachable -> false

let handle_notes ~sw ~clock ~host ~run ~slots ~changes agent (ctx : Route_handler.context) =
  let cap = 600 * 1024 in
  let session = Auth.agent_session agent in
  let name = Token.Session_name.to_string (Token.live_session session)
  and created = Token.live_created session
  and nonce = Token.Nonce.to_string (Token.live_nonce session) in
  let current () =
    check host name created nonce && active_session host name created
  in
  let scope =
    [ ("session", identity name (`Float created)); ("nonce", str nonce) ]
  in
  let denied = reply 403 [ ("status", str "denied") ] in
  let uncertain = reply 200 [ ("status", str "uncertain") ] in
  let dispatch tool arguments =
    if not (current ()) then Error (error 401 "Session changed")
    else
      match
        Mesh_artifact_lifecycle.serial (fun () ->
            run (request "notes-prepare" (("tool", tool) :: scope)))
      with
      | Some grant when A.get "allowed" grant = `Bool true -> (
          if A.get "status" grant = str "unavailable" then Error unavailable
          else if not (current ()) then Error (error 401 "Session changed")
          else
            match
              run
                (request "notes-call"
                   (("tool", tool) :: ("arguments", arguments) :: scope))
            with
            | None -> Error uncertain
            | Some outcome -> Ok (grant, outcome))
      | Some _ -> Error denied
      | None -> Error unavailable
  in
  let execute ~handoff tool arguments =
    (* Leave room for helper cleanup and the recording wait within the
       bridge deadline. *)
    match Eio.Time.with_timeout clock 34. (fun () -> Ok (dispatch tool arguments)) with
    | Error `Timeout -> uncertain
    | Ok (Error refused) -> refused
    | Ok (Ok (grant, outcome)) -> (
        match A.get "status" outcome with
        | `String "success" ->
            let record () =
              Mesh_artifact_lifecycle.serial (fun () ->
                  let attributed = tool <> str "revoke_share" && current () in
                  run
                    (request "notes-record"
                       [
                         ("session", identity name (`Float created));
                         ("generation", A.get "generation" grant);
                         ("outcome", outcome);
                         ("attributed", `Bool attributed);
                       ]))
            in
            (* Own the recording attempt in the server so that a confirmed
               revoke can still be recorded after the caller stops waiting. *)
            let result, resolve = Eio.Promise.create () in
            Eio.Fiber.fork_daemon ~sw (fun () ->
                Fun.protect ~finally:(fun () -> decr slots) (fun () ->
                    let attempt () =
                      try Ok (record ()) with
                      | A.Invalid | Eio.Io _ | Unix.Unix_error _ -> Ok None
                    in
                    let recorded =
                      (* Allow a confirmed revoke to reach its bounded worker
                         even if the catalogue guard is contended. *)
                      if tool = str "revoke_share" then attempt ()
                      else Eio.Time.with_timeout clock 20. attempt
                    in
                    (* Published here, not with the answer: the write may end
                       after the caller stopped waiting. An unknown outcome may
                       have been written, so the page reads again. *)
                    let changed, confirmed =
                      match recorded with
                      | Ok (Some r) ->
                          let catalogue = A.get "catalogue" r in
                          ( not (List.mem catalogue [ str "not-applicable"; str "not-recorded" ]),
                            List.mem catalogue [ str "not-applicable"; str "recorded" ] )
                      | Ok None | Error `Timeout -> (true, false)
                    in
                    if changed then
                      if tool = str "revoke_share" then Artifact_changes.all changes
                      else Artifact_changes.session changes ~name ~created;
                    if not confirmed then
                      Artifact_changes.unrecorded changes ~name ~created
                        ~at:(Eio.Time.now clock);
                    Eio.Promise.resolve resolve recorded);
                `Stop_daemon);
            handoff := true;
            let status =
              match Eio.Time.with_timeout clock 8. (fun () -> Eio.Promise.await result) with
              | Error `Timeout -> str "uncertain"
              | Ok recorded -> (
                  match Option.map (A.get "catalogue") recorded with
                  | Some (`String ("recorded" | "not-applicable" | "not-recorded" | "uncertain") as status) -> status
                  (* A lost or invalid worker response cannot establish whether
                     the catalogue write was published. *)
                  | _ -> str "uncertain")
            in
            reply 200
              ([ ("status", str "success"); ("catalogue", status) ]
              @
              if status = str "uncertain" then
                [ ("warning", str "Upstream succeeded; catalogue update unconfirmed. Do not replay the operation.") ]
              else if status = str "not-recorded" then
                [ ("warning", str "Upstream succeeded; reference not recorded. Do not replay the operation.") ]
              else [])
        | `String "denied" -> denied
        | `String ("invalid" | "unavailable" | "upstream-error" | "uncertain") as status ->
            reply 200 [ ("status", status) ]
        | _ -> uncertain)
  in
  match Json_api.read_body ~cap ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body when Json_api.over ~cap body ->
      Json_api.respond (error 413 "Notes operation too large")
  | Ok body ->
      let result =
        match Json_api.decode_object ~max_bytes:cap body.bytes with
        | Ok fields when Py_request.query_empty (Py_request.query ctx.request)
          -> (
            match List.sort compare fields with
            | [
             ("arguments", (`Assoc _ as arguments));
             ("tool", (`String _ as tool));
            ] ->
                if !slots >= 4 then
                  error 429 "Connector busy; do not automatically replay"
                else (
                  incr slots;
                  let handoff = ref false in
                  Fun.protect
                    ~finally:(fun () -> if not !handoff then decr slots)
                    (fun () -> execute ~handoff tool arguments))
            | _ -> error 400 "Invalid Notes operation")
        | Ok _ | Error `Invalid -> error 400 "Invalid Notes operation"
      in
      Json_api.respond result

let handle_work ~host ~run ~slots _owner (ctx : Route_handler.context) =
  let cap = 128 * 1024 in
  let result =
    if
      Py_request.header_first ctx.request "content-type"
      <> Some "application/json"
    then error 415 "Content-Type must be application/json"
    else
      match Json_api.read_body ~cap ctx.body with
      | Error `Unreadable -> error 400 "Invalid Work attachment request"
      | Ok body when Json_api.over ~cap body ->
          error 413 "Work attachment request too large"
      | Ok body -> (
          match Json_api.decode_object ~max_bytes:cap body.bytes with
          | Error `Invalid -> error 400 "Invalid Work attachment request"
          | Ok fields ->
              let value = `Assoc fields in
              let verify () =
                if A.get "action" value <> str "attach" then Ok ()
                else
                  match A.get "session" value with
                  | `Assoc scope -> (
                      match
                        ( List.assoc_opt "name" scope,
                          List.assoc_opt "created" scope )
                      with
                      | Some (`String name), Some (`Float created)
                        when Float.is_finite created ->
                          listing host name created None
                      | Some (`String name), Some (`Int created) ->
                          listing host name (float_of_int created) None
                      | _ -> Error (error 400 "Invalid session"))
                  | _ -> Error (error 400 "Invalid session")
              in
              let refuse (failure : Json_api.reply) =
                match A.get "action" value, A.get "request_id" value with
                | `String ("attach" | "detach"), (`String _ as request_id) ->
                    reply failure.status
                      [ ("status", str "refused"); ("context", A.get "context" value);
                        ("request_id", request_id) ]
                | _ -> failure
              in
              if A.get "op" value <> str "work-tools" then
                error 400 "Invalid Work attachment request"
              else if !slots >= 4 then refuse unavailable
              else (
                incr slots;
                Fun.protect
                  ~finally:(fun () -> decr slots)
                  (fun () ->
                    match verify () with
                    | Error failure -> refuse failure
                    | Ok () -> (
                        let result = run value in
                        match (verify (), result) with
                        | Error failure, _ -> failure
                        | Ok (), None -> unavailable
                        | Ok (), Some result
                          when A.get "action" value = str "read" -> (
                            match host_sessions host with
                            | Error failure -> failure
                            | Ok rows ->
                                let live =
                                  List.map
                                    (fun row ->
                                      `Assoc
                                        [
                                          ("name", A.get "name" row);
                                          ("created", A.get "created" row);
                                        ])
                                    rows
                                in
                                reply 200
                                  (("live_sessions", `List live)
                                  :: A.fields result))
                        | Ok (), Some result -> reply 200 (A.fields result)))))
  in
  Json_api.respond result

let routes ~sw ~clock ~mgr ~conf_dir ~install_dir ~host ~changes =
  let call_worker = worker ~clock ~mgr ~conf_dir ~install_dir in
  let notes_slots = ref 0 and work_slots = ref 0 in
  Route_handler.
    [
      Native
        ( Route_registry.get_api_session_artifacts,
          handle_list ~host ~run:call_worker );
      Native
        ( Route_registry.post_api_session_notes,
          handle_notes ~sw ~clock ~host ~run:call_worker ~slots:notes_slots
            ~changes );
      Native
        ( Route_registry.post_api_session_project_tools,
          handle_work ~host ~run:call_worker ~slots:work_slots );
    ]
