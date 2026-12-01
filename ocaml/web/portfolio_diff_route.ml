(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Portfolio = Mesh_project_reads.Portfolio
module Pyjson = Mesh_project_reads.Pyjson

let prefix = "/api/portfolio/diff/"

(* raise web.HTTPNotFound() *)
let not_found () = Json_api.respond (Json_api.text 404 "404: Not Found")

(* bool(request.query): yarl drops the empty pieces between '&' *)
let has_query target =
  match Request_target.query target with
  | None -> false
  | Some query -> List.exists (fun piece -> piece <> "") (String.split_on_char '&' query)

(* request.match_info["selector"]: the decoded path after the route's literal *)
let selector_of target =
  let path = Request_target.path target in
  if String.starts_with ~prefix path then
    Portfolio.Selector.of_untrusted
      (String.sub path (String.length prefix) (String.length path - String.length prefix))
  else None

(* ptyhost.request({"op": "list"}): the reply as it came; a refusal is an
   object, which the revalidation rejects as a list *)
let live_list hub =
  match (Front_state.effects hub).Front_state.host (`Assoc [ ("op", `String "list") ]) with
  | Front_state.Reply reply -> Some reply
  | Front_state.Refused _ | Front_state.Refused_not_text | Front_state.Unreachable -> None

let diff hub store ~mgr ~clock ~gate ~executable (_ : Auth.owner Auth.request)
    (ctx : Route_handler.context) =
  match Request_target.parse (Http.Request.resource ctx.request) with
  | Error `Bad_target -> not_found ()
  | Ok target -> (
      let has_query = has_query target in
      let route =
        if has_query then Portfolio.Diff_not_found
        else
          match selector_of target with
          | None -> Portfolio.Diff_not_found
          | Some selector ->
              Portfolio.diff_route store ~has_query ~live:(live_list hub)
                ~selector:(selector :> string)
                ~now:((Front_state.effects hub).Front_state.wall ())
      in
      match route with
      | Portfolio.Diff_not_found -> not_found ()
      | Portfolio.Diff_run cwd ->
          let result = Portfolio.run_contextual_diff ~mgr ~clock ~gate ~executable cwd in
          Json_api.respond
            (Json_api.json_response 200 (Pyjson.dumps_default (Portfolio.diff_result_to_json result))))

let routes hub store ~mgr ~clock ~install_dir =
  let gate = Eio.Semaphore.make Portfolio.max_contextual_diff_processes in
  let executable = Portfolio.contextual_diff_path install_dir in
  [
    Route_handler.Native
      (Route_registry.get_api_portfolio_diff_selector, diff hub store ~mgr ~clock ~gate ~executable);
  ]
