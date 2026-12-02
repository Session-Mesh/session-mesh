(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let api_adopt owner (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  Lifecycle_routes.with_body ctx (fun body -> Adopt_owner.adopt owner ~body)

(* POST /api/adopt on an adopt owner already created (pending.json loaded): starts the idle watcher *)
let owner_routes ~sw owner =
  Adopt_owner.start ~sw owner;
  Route_handler.[ Native (Route_registry.post_api_adopt, api_adopt owner) ]
