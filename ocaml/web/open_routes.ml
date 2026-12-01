(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* _require_empty_body, then the command for the token's incarnation *)
let queue hub command (agent : Auth.agent Auth.request) (ctx : Route_handler.context) =
  match Json_api.read_body ~cap:0 ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body when Json_api.over ~cap:0 body ->
      Json_api.respond (Json_api.text 400 "Empty body expected")
  | Ok _ ->
      let live = Auth.agent_session agent in
      ignore
        (Front_state.call hub
           (Front_state.Open_record
              {
                session =
                  Session_token.Session_name.to_string
                    (Session_token.live_session live);
                identity = Session_token.live_created live;
                command;
              }));
      Json_api.respond (Json_api.json_response 200 {|{"ok": true}|})

let routes hub =
  Route_handler.
    [
      Native (Route_registry.post_api_board_self_open, queue hub Open_queue.Board_open);
      Native
        (Route_registry.post_api_board_self_refresh, queue hub Open_queue.Board_refresh);
      Native
        ( Route_registry.post_api_demo_scene_self_open,
          queue hub (Open_queue.Demo_open None) );
    ]
