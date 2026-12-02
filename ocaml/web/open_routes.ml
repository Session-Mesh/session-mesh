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

(* the hub's answers to a whiteboard write and a document open ([G2_routes.hub],
   [G3_routes.opens]): the registry and the queue [GET /api/sessions] reads *)
let float_of_created = function
  | `Int n -> float_of_int n
  | `Float f -> f
  | _ -> invalid_arg "a session's creation time is a number"

let board_hub hub =
  {
    G2_routes.board_updated =
      (fun ~name ~version ~identity ~agent ->
        let identity = float_of_created identity in
        let envelope =
          `Assoc
            [
              ("v", `Int 0);
              ("type", `String "board.updated");
              ("source", `String name);
              ( "object",
                `Assoc
                  [
                    ("kind", `String "board");
                    ("id", `String name);
                    ("version", version);
                  ] );
              ("at", `Float (Wall_clock.now ()));
            ]
        in
        ignore
          (Front_state.call hub
             (Front_state.Board_updated
                { envelope; identity; name; refresh = agent })));
    demo_open =
      (fun ~session ~identity ~demo_id ->
        ignore
          (Front_state.call hub
             (Front_state.Open_record
                {
                  session;
                  identity = float_of_created identity;
                  command = Open_queue.Demo_open (Some demo_id);
                })));
  }

let opens hub =
  {
    G3_routes.record =
      (fun build -> Front_state.call hub (Front_state.Open_document build));
    targets =
      (fun ~session -> Front_state.call hub (Front_state.Open_targets session));
  }

let writes hub ~g2 ~g3 =
  G2_routes.write_routes g2 (board_hub hub)
  @ G3_routes.opens_routes g3 (opens hub)
