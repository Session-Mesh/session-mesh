(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let api_adopt owner (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  Lifecycle_routes.with_body ctx (fun body -> Adopt_owner.adopt owner ~body)

let on_listing (o : Front_main.owners) ~sw ~env ~config =
  let lifecycle, launch, routes = Lifecycle_routes.restore_group o ~env ~config in
  let owner = Adopt_owner.create ~lifecycle ~launch ~sessions:o.sessions ~idle:o.idle () in
  Adopt_owner.start ~sw owner;
  routes @ Route_handler.[ Native (Route_registry.post_api_adopt, api_adopt owner) ]
