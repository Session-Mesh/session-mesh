(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let api_adopt owner (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  Lifecycle_routes.with_body ctx (fun body -> Adopt_owner.adopt owner ~body)

let with_launch (o : Front_main.owners) ~sw ~lifecycle ~launch =
  let owner = Adopt_owner.create ~lifecycle ~launch ~sessions:o.sessions ~idle:o.idle () in
  Adopt_owner.start ~sw owner;
  Lifecycle_routes.restore_routes o ~lifecycle ~launch
  @ Route_handler.[ Native (Route_registry.post_api_adopt, api_adopt owner) ]

let on_listing (o : Front_main.owners) ~sw ~env ~config =
  let lifecycle = Lifecycle_routes.lifecycle_of ~env ~config in
  with_launch o ~sw ~lifecycle ~launch:(Lifecycle_routes.launch_owner o ~env ~config lifecycle)
