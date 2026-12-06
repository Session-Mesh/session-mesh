(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module H = Front_history

type live = { host : string option }

type live_where = Mesh_history_state.Agent.t -> H.Sid.t -> live option

type backends = {
  history : H.t;
  registry : string;
  live_where : live_where;
  accounts : History_accounts.t;
  search : string list -> (string list, H.literal_error) result;
  blocking : 'a. (unit -> 'a) -> 'a;
}

(* An aiohttp HTTPException raised in the middle of a handler: its reply. *)
exception Stop of Json_api.reply

let stop reply = raise (Stop reply)

let bare code =
  Json_api.text code
    (Printf.sprintf "%d: %s" code (Http.Status.reason_phrase_of_code code))

let answer f =
  match f () with
  | reply -> Json_api.respond reply
  | exception Stop reply -> Json_api.respond reply

let json value = Json_api.json_response 200 (Py_json.dumps value)

let query view =
  Term_query.of_string
    (Option.value ~default:""
       (Request_target.query (Request_view.target view)))

let segment view k =
  Option.value ~default:""
    (List.nth_opt
       (String.split_on_char '/'
          (Request_target.path_safe (Request_view.target view)))
       k)

(* ---------------------------------------------------------------- the registry *)

exception Registry_failed of string

(* logged as server.py logs the RuntimeError of fsutil.conversation_request *)
let () =
  Printexc.register_printer (function
    | Registry_failed message -> Some ("RuntimeError: " ^ message)
    | _ -> None)

(* [fsutil.conversation_request]: the result, or what it raises (a 500) *)
let registry_request b op fields =
  let request =
    `Assoc
      ((("version", `Int 1) :: ("op", `String op) :: fields)
        : (string * Yojson.Safe.t) list)
  in
  let response =
    b.blocking (fun () ->
        Mesh_native_frame.conversation ~conf_dir:(Filename.dirname b.registry)
          request)
  in
  match response with
  | Error message -> raise (Registry_failed message)
  | Ok response -> (
  match response with
  | `Assoc [ ("version", `Int 1); ("error", `String "registry_unreadable") ] ->
      `Unreadable
  | `Assoc fields -> (
      match
        ( List.sort compare (List.map fst fields),
          List.assoc_opt "result" fields )
      with
      | [ "result"; "version" ], Some result -> `Result result
      | _ -> raise (Registry_failed Mesh_native_frame.conversation_failed))
  | _ -> raise (Registry_failed Mesh_native_frame.conversation_failed))

let registry_required b op fields =
  match registry_request b op fields with
  | `Result r -> r
  | `Unreadable ->
      raise (Registry_failed "conversation-name registry unreadable")

let names_gen entries =
  let text =
    Py_json.dumps ~sort_keys:true ~ensure_ascii:false ~compact:true entries
  in
  String.sub Digestif.SHA256.(to_hex (digest_string text)) 0 16

let merge a b =
  let a' =
    List.map
      (fun (k, v) ->
        match List.assoc_opt k b with Some v' -> (k, v') | None -> (k, v))
      a
  in
  a' @ List.filter (fun (k, _) -> not (List.mem_assoc k a)) b

(* ---------------------------------------------------------------- arguments *)

(* [_hist_key]: an agent of the index and an id of SID_RE, else 400 *)
let hist_key view =
  match
    ( Mesh_history_state.Agent.of_string (segment view 3),
      H.Sid.of_string (segment view 4) )
  with
  | Some agent, Some sid -> (agent, sid)
  | None, _ | _, None -> stop (bare 400)

(* [_int_param(value, None, 0, 2**63)]: an integer beyond the native range is
   beyond every generation either way *)
let since_param q =
  match Term_query.first q "gen" with
  | None -> None
  | Some text -> Option.map (fun n -> max 0 n) (G2_routes.python_int text)

(* [history_detail]: a session not indexed yet while a scan runs may be late *)
let detail_in history agent sid =
  let d = H.call history (H.Detail (agent, sid)) in
  let d =
    match d with
    | Some _ -> d
    | None ->
        let scan = H.scan history in
        if H.scan_done scan then d
        else (
          (match H.await_scan history scan ~timeout:10. with
          | `Done -> ()
          | `Timed_out ->
              stop
                (Json_api.text 503
                   "History is being indexed, try again in a moment"));
          H.call history (H.Detail (agent, sid)))
  in
  match d with
  | Some (`Assoc fields) -> fields
  | Some _ | None -> stop (Json_api.text 404 "Session not found")

let history_detail b agent sid = detail_in b.history agent sid

let detail_or_refusal history agent sid =
  match detail_in history agent sid with
  | fields -> Ok fields
  | exception Stop reply -> Error reply

(* [_sync_history_roots] *)
let sync_roots b =
  ignore
    (H.call b.history (H.Set_account_roots (History_accounts.roots b.accounts))
      : bool)

(* [HTTPConflict(text=f"{agent} is still running in {live.get('host') or 'the mesh'}: stop it first")] *)
let live_refusal agent live =
  let where = match live.host with Some "" | None -> "the mesh" | Some h -> h in
  Json_api.text 409
    (Printf.sprintf "%s is still running in %s: stop it first"
       (Mesh_history_state.Agent.to_string agent)
       where)

(* ---------------------------------------------------------------- handlers *)

let api_history b owner (_ : Route_handler.context) =
  answer @@ fun () ->
  sync_roots b;
  let q = query (Auth.view owner) in
  let scan = H.scan b.history in
  ignore (H.await_scan b.history scan ~timeout:2. : [ `Done | `Timed_out ]);
  let indexing = not (H.scan_done scan) in
  let since = since_param q in
  let status = H.call b.history H.Status in
  let entries = registry_required b "snapshot" [] in
  let gen = names_gen entries in
  let names_unchanged = Term_query.first q "names_gen" = Some gen in
  let metadata ~degraded =
    [
      ("names_gen", `String gen);
      ("names_unchanged", `Bool names_unchanged);
      ("degraded", `Bool degraded);
      ("skipped", `Int status.skipped);
    ]
    @ if names_unchanged then [] else [ ("mesh_names", entries) ]
  in
  if since = Some status.gen then
    json
      (`Assoc
         ([
            ("gen", `Int status.gen);
            ("unchanged", `Bool true);
            ("indexing", `Bool indexing);
          ]
         @ metadata ~degraded:status.degraded))
  else
    match H.call b.history (H.Listing since) with
    | Error (H.Raised name) ->
        prerr_endline (Printf.sprintf "history: listing failed (%s)" name);
        json
          (`Assoc
             ([ ("listing_failed", `Bool true); ("indexing", `Bool indexing) ]
             @ metadata ~degraded:true))
    | Ok (items, gone, full) ->
        json
          (`Assoc
             ([
                ("gen", `Int status.gen);
                ("full", `Bool full);
                ("sessions", `List items);
                ("gone", `List gone);
                ("indexing", `Bool indexing);
              ]
             @ metadata ~degraded:status.degraded))

let api_history_search b owner (_ : Route_handler.context) =
  answer @@ fun () ->
  let q =
    Option.value ~default:"" (Term_query.first (query (Auth.view owner)) "q")
  in
  match Mesh_history_index.search_guard q with
  | None -> json (`List [])
  | Some q ->
      let ranked =
        Option.value ~default:[] (H.call b.history (H.Db_search q))
      in
      let found =
        match H.call b.history (H.Search_argv q) with
        | None | Some [] -> []
        | Some argv -> (
            match b.search argv with
            | Ok paths -> H.call b.history (H.Search_ids paths)
            | Error H.Timed_out -> stop (Json_api.text 504 "Search took too long")
            | Error H.Replaced ->
                stop (Json_api.text 409 "Search replaced by a newer one"))
      in
      let stored = H.search_store b.history q in
      json
        (`List
           (List.map
              (fun s -> `String s)
              (Mesh_history_index.merge_search ~ranked ~found ~stored)))

let api_history_detail b owner (_ : Route_handler.context) =
  answer @@ fun () ->
  sync_roots b;
  let agent, sid = hist_key (Auth.view owner) in
  let detail = history_detail b agent sid in
  let field k = Option.value ~default:`Null (List.assoc_opt k detail) in
  let fields =
    match
      registry_required b "enrich" [ ("agent", field "agent"); ("id", field "id") ]
    with
    | `Assoc fields -> fields
    | _ -> raise (Registry_failed "enrich")
  in
  let extra =
    History_accounts.choices_json
      (History_accounts.choices b.accounts agent
         ~holders:(H.call b.history (H.Holders (agent, sid))))
  in
  json (`Assoc (merge (merge detail fields) extra))

let api_history_delete b owner (_ : Route_handler.context) =
  answer @@ fun () ->
  let agent, sid = hist_key (Auth.view owner) in
  let name = Mesh_history_state.Agent.to_string agent in
  (match b.live_where agent sid with
  | None -> ()
  | Some live -> stop (live_refusal agent live));
  ignore (history_detail b agent sid : (string * Yojson.Safe.t) list);
  (match H.call b.history (H.Delete (agent, sid)) with
  | Ok () -> ()
  | Error H.Not_found -> stop (Json_api.text 404 "Session not found")
  | Error H.Unsupported ->
      stop
        (Json_api.text 400
           (Printf.sprintf
              "Mesh does not delete %s conversations: remove it with %s itself"
              name name))
  | Error H.Busy ->
      stop
        (Json_api.text 409
           "Transcript modified less than 2 min ago: the session may still be \
            running")
  | Error (H.Io message) -> failwith message);
  (match
     registry_request b "forget"
       [ ("agent", `String name); ("sid", `String (H.Sid.to_string sid)) ]
   with
  | `Result _ -> ()
  | `Unreadable ->
      prerr_endline
        "conversation names: registry unreadable; forget skipped, file preserved");
  json (`Assoc [ ("ok", `Bool true) ])

let routes b =
  Route_handler.
    [
      Native (Route_registry.get_api_history, api_history b);
      Native (Route_registry.get_api_history_search, api_history_search b);
      Native (Route_registry.get_api_history_agent_sid, api_history_detail b);
      Native (Route_registry.delete_api_history_agent_sid, api_history_delete b);
    ]
