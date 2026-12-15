(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module A = Front_session_actions

(* yarl's query pairs in order (yarl 1.25): pieces split on '&', an empty piece skipped (Term_query keeps it as
   an empty pair), each piece cut at its first '=' and unquoted by Term_query. A key or value that is not UTF-8
   once unquoted stays as its bytes where yarl puts U+FFFD: the handlers only test which keys are present. *)
let query_pairs target =
  match String.index_opt target '?' with
  | None -> []
  | Some i ->
      String.split_on_char '&' (String.sub target (i + 1) (String.length target - i - 1))
      |> List.filter (fun piece -> piece <> "")
      |> List.concat_map (fun piece ->
          let q = Term_query.of_string piece in
          List.map (fun k -> (k, Option.value (Term_query.first q k) ~default:"")) (Term_query.keys q))

let request_id ~prefix ~suffix (request : Http.Request.t) =
  match Request_target.parse (Http.Request.resource request) with
  | Error `Bad_target -> None
  | Ok target ->
      let path = Request_target.path target in
      let p = String.length prefix and s = String.length suffix and n = String.length path in
      if n > p + s && String.sub path 0 p = prefix && String.sub path (n - s) s = suffix then
        Some (String.sub path p (n - p - s))
      else None

let to_request (ctx : Route_handler.context) ~body ~request_id =
  let r = ctx.request in
  {
    G7b_action_routes.meth = Http.Method.to_string (Http.Request.meth r);
    query = query_pairs (Http.Request.resource r);
    headers = Http.Header.to_list (Http.Request.headers r);
    body;
    match_info = (match request_id with Some id -> [ ("request_id", id) ] | None -> []);
  }

let respond (ctx : Route_handler.context) outcome = Lifecycle_routes.respond ~request:ctx.request outcome

(* the body as aiohttp reads it: at most BODY_MAX, one more byte says it is over *)
let with_body (ctx : Route_handler.context) ~request_id f =
  match Json_api.read_body ~cap:G7b_body.body_max ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body -> respond ctx (f (to_request ctx ~body:body.Json_api.bytes ~request_id))

let actions = "/api/session-actions/"
let switch_status = "/api/session-actions/operator/switch/"
let id_of ctx ~suffix = request_id ~prefix:actions ~suffix ctx.Route_handler.request

let same_origin ~trust_proxy proof =
  Origin.same_origin
    (if trust_proxy then Origin.Trust_forwarded_host else Origin.Keep_host_proxies_only)
    (Auth.view proof)

let claim t (owner : A.owner) ctx = with_body ctx ~request_id:(id_of ctx ~suffix:"/claim") (A.claim t owner)

let operator_switch_status ~trust_proxy t (browser : A.browser) (ctx : Route_handler.context) =
  let request_id = request_id ~prefix:switch_status ~suffix:"" ctx.request in
  respond ctx
    (A.operator_switch_status t browser ~same_origin:(same_origin ~trust_proxy browser)
       (to_request ctx ~body:"" ~request_id))

let request t (agent : A.agent) (ctx : Route_handler.context) =
  match Http.Request.meth ctx.request with
  | `GET | `HEAD -> respond ctx (A.request t agent (to_request ctx ~body:"" ~request_id:None))
  | `POST | `PUT | `DELETE | `OPTIONS | `TRACE | `CONNECT | `PATCH | `Other _ ->
      with_body ctx ~request_id:None (A.request t agent)

let decision t (owner : A.owner) ctx = with_body ctx ~request_id:(id_of ctx ~suffix:"/decision") (A.decision t owner)

let recover_fence t (owner : A.owner) ctx =
  with_body ctx ~request_id:(id_of ctx ~suffix:"/recover-fence") (A.recover_fence t owner)

let operator_switch ~trust_proxy t (browser : A.browser) ctx =
  with_body ctx ~request_id:None (A.operator_switch t browser ~same_origin:(same_origin ~trust_proxy browser))

let operator_restart ~trust_proxy t (browser : A.browser) ctx =
  with_body ctx ~request_id:None (A.operator_restart t browser ~same_origin:(same_origin ~trust_proxy browser))

let routes ~trust_proxy t =
  Route_handler.
    [
      Native (Route_registry.post_api_session_actions_request_id_claim, claim t);
      Native (Route_registry.get_api_session_actions_operator_switch_request_id, operator_switch_status ~trust_proxy t);
    ]

let store_owned_status = 75

let open_store conf =
  match
    Session_request_db.open_store
      ~retain_terminal:(Front_session_actions.retain_terminal conf)
      (Session_request_db.file conf)
  with
  | Ok store -> store
  | Error (Session_request_db.Held reason) ->
      (* another owner holds the store's lock: status 75 (EX_TEMPFAIL), apart from every other
         start failure, so a service manager does not restart into the same refusal
         (RestartPreventExitStatus=75 in the units) *)
      prerr_endline ("session-mesh: refusing to start: " ^ reason);
      exit store_owned_status
  | Error (Session_request_db.Refused reason) ->
      prerr_endline ("session-mesh: refusing to start: " ^ reason);
      exit 1
  | Error (Session_request_db.Unusable reason) ->
      prerr_endline ("session-mesh: session requests unusable: " ^ reason);
      exit 1

let self_accounts t accounts (agent : A.agent) (ctx : Route_handler.context) =
  respond ctx (Session_self_accounts.handle t accounts agent (to_request ctx ~body:"" ~request_id:None))

let actions_of ?(pending = fun host ->
                   let module H = (val host : G7b_host.HOST) in
                   (module Front_session_actions.Unwired (H) : Front_session_actions.PENDING)) ~sw ~env ~config ~store () =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  Front_session_actions.create ~sw ~clock
    ~pty:(Pty_client.unix ~net config.Front_env.pty_socket)
    ~conf_dir:(Lifecycle_stores.conf_dir config.Front_env.conf_dir) ~store ~pending

let extra_native ~sw ~env ~config =
  let store = open_store (Lifecycle_stores.conf_dir config.Front_env.conf_dir) in
  Eio.Switch.on_release sw (fun () -> Session_request_db.close store);
  routes ~trust_proxy:config.Front_env.trust_proxy (actions_of ~sw ~env ~config ~store ())

(* the effects of the requests and of their execution: the launch owner given (its settings, options,
   catalogue, accounts program and new_session), the listing's describer and alias cache; mesh-platform found
   as work_command finds it *)
let effects_of (o : Front_main.owners) ~env ~config ~launch =
  let deps = Launch_owner.deps launch in
  let installation =
    { Mesh_work_api.getenv = deps.Launch_owner.getenv; home = Option.value (deps.getenv "HOME") ~default:"/";
      install_dir = o.install_dir }
  in
  let work_command name =
    match Mesh_work_api.helper_command installation name with Ok found -> found | Error `Not_absolute -> None
  in
  Session_action_effects.create ~mgr:(Eio.Stdenv.process_mgr env) ~clock:(Eio.Stdenv.clock env) ~launch
    ~view:o.view_accounts ~describe:o.describe ~platform:(work_command "mesh-platform") ~work_command
    ~install_dir:o.install_dir ~conf_dir:config.Front_env.conf_dir

(* _read_extras's sessionRequests: the store read in a system thread (it prunes), the projection in the fibre; a
   failure is logged and keeps the last value, as each of Python's extras *)
let listing_requests effects t () =
  match
    Session_action_effects.listed_requests effects
      (Eio_unix.run_in_systhread ~label:"session-requests" (fun () ->
           Session_request_db.pending (Front_session_actions.store t)))
  with
  | items -> Some (`List items)
  | exception (Eio.Cancel.Cancelled _ as c) -> raise c
  | exception e ->
      print_endline ("sessions: sessionRequests: " ^ Printexc.to_string e);
      flush stdout;
      None

type with_launch = {
  actions : Front_session_actions.t;
  routes : Route_handler.native list;
  listed_requests : unit -> Yojson.Safe.t option;
}

let with_launch (o : Front_main.owners) ~sw ~env ~config ~launch ~store =
  let effects = effects_of o ~env ~config ~launch in
  let t = actions_of ~pending:(Session_action_effects.pending effects) ~sw ~env ~config ~store () in
  let trust_proxy = config.Front_env.trust_proxy in
  {
    actions = t;
    listed_requests = listing_requests effects t;
    routes =
      routes ~trust_proxy t
      @ Route_handler.
          [
            Native
              ( Route_registry.get_api_session_actions_self_accounts,
                self_accounts t (Session_self_accounts.of_view o.view_accounts) );
            Native (Route_registry.get_api_session_actions_self_request, request t);
            Native (Route_registry.post_api_session_actions_self_request, request t);
            Native (Route_registry.post_api_session_actions_request_id_decision, decision t);
            Native (Route_registry.post_api_session_actions_request_id_recover_fence, recover_fence t);
            Native (Route_registry.post_api_session_actions_operator_switch, operator_switch ~trust_proxy t);
            Native (Route_registry.post_api_session_actions_operator_restart, operator_restart ~trust_proxy t);
          ];
  }
