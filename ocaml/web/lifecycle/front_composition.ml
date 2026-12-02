(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type 'route composed = { routes : 'route list; close : unit -> unit }

type ('store, 'launch, 'adopt, 'actions, 'route) steps = {
  open_store : unit -> 'store;
  close_store : 'store -> unit;
  launch_owner : unit -> 'launch;
  adopt_owner : 'launch -> 'adopt;
  restore_routes : 'launch -> 'route list;
  adopt_routes : 'adopt -> 'route list;
  session_actions : 'store -> 'launch -> 'actions * 'route list;
  provide_requests : 'actions -> unit;
  start : 'actions -> unit;
}

(* One let per step: never a list expression, whose operands OCaml evaluates right to left. *)
let sequence s =
  let store = s.open_store () in
  let closed = ref false in
  let close () =
    if not !closed then begin
      closed := true;
      s.close_store store
    end
  in
  match
    let launch = s.launch_owner () in
    let adopt = s.adopt_owner launch in
    let restore = s.restore_routes launch in
    let adopt_routes = s.adopt_routes adopt in
    let actions, action_routes = s.session_actions store launch in
    s.provide_requests actions;
    s.start actions;
    restore @ adopt_routes @ action_routes
  with
  | routes -> { routes; close }
  | exception e ->
      let bt = Printexc.get_raw_backtrace () in
      close ();
      Printexc.raise_with_backtrace e bt

type ('store, 'launch, 'adopt, 'built, 'actions, 'listed, 'route) deps = {
  store : unit -> 'store;
  release : 'store -> unit;
  launch : unit -> 'launch;
  adopt : 'launch -> 'adopt;
  restore : 'launch -> 'route list;
  adopt_bound : 'adopt -> 'route list;
  session_actions_on : 'store -> 'launch -> 'built;
  routes_of : 'built -> 'route list;
  listed_of : 'built -> 'listed;
  provide : 'listed -> unit;
  actions_of : 'built -> 'actions;
  start_actions : 'actions -> unit;
}

let steps_of d =
  {
    open_store = d.store;
    close_store = d.release;
    launch_owner = d.launch;
    adopt_owner = d.adopt;
    restore_routes = d.restore;
    adopt_routes = d.adopt_bound;
    session_actions =
      (fun store launch ->
        let built = d.session_actions_on store launch in
        (built, d.routes_of built));
    provide_requests = (fun built -> d.provide (d.listed_of built));
    start = (fun built -> d.start_actions (d.actions_of built));
  }

let compose (o : Front_main.owners) ~sw ~env ~config =
  let lifecycle = Lifecycle_routes.lifecycle_of ~env ~config in
  sequence
    (steps_of
       {
         store = (fun () -> Session_action_routes.open_store (Lifecycle_stores.conf_dir config.Front_env.conf_dir));
         release = Session_request_db.close;
         launch = (fun () -> Lifecycle_routes.launch_owner o ~env ~config lifecycle);
         adopt = (fun launch -> Adopt_owner.create ~lifecycle ~launch ~sessions:o.sessions ~idle:o.idle ());
         restore = (fun launch -> Lifecycle_routes.restore_routes o ~lifecycle ~launch);
         adopt_bound = Adopt_routes.owner_routes ~sw;
         session_actions_on =
           (fun store launch -> Session_action_routes.with_launch o ~sw ~env ~config ~launch ~store);
         routes_of = (fun w -> w.Session_action_routes.routes);
         listed_of = (fun w -> w.Session_action_routes.listed_requests);
         provide = o.provide_session_requests;
         actions_of = (fun w -> w.Session_action_routes.actions);
         start_actions = Front_session_actions.start;
       })

let on_listing (o : Front_main.owners) ~sw ~env ~config =
  let c = compose o ~sw ~env ~config in
  Eio.Switch.on_release sw c.close;
  c.routes

type options = { own_session_actions : bool }

let mesh_web = { own_session_actions = false }

let run options =
  if not options.own_session_actions then Front_main.run ~native_events:false ()
  else
    Front_main.run ~native_on_listing:on_listing ~native_listing:true ~native_config:true ~native_events:false ()
