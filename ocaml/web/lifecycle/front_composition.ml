(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type 'route composed = {
  routes : 'route list;
  start : unit -> (unit, string) result;
  stop : unit -> unit;
  close : unit -> unit;
}

type ('ctx, 'store, 'launch, 'adopt, 'actions, 'route) steps = {
  open_store : unit -> 'store;
  close_store : 'store -> unit;
  launch_owner : 'ctx -> 'launch;
  adopt_owner : 'ctx -> 'launch -> 'adopt;
  restore_routes : 'ctx -> 'launch -> 'route list;
  history_routes : 'ctx -> 'launch -> 'route list;
  adopt_routes : 'ctx -> 'adopt -> 'route list;
  session_actions : 'ctx -> 'store -> 'launch -> 'actions * 'route list;
  provide_requests : 'ctx -> 'actions -> unit;
  start : 'actions -> (unit, string) result;
  stop : 'actions -> unit;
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
  let closing_on_failure f =
    match f () with
    | v -> v
    | exception e ->
        let bt = Printexc.get_raw_backtrace () in
        close ();
        Printexc.raise_with_backtrace e bt
  in
  fun ctx ->
    closing_on_failure @@ fun () ->
    let launch = s.launch_owner ctx in
    let adopt = s.adopt_owner ctx launch in
    let restore = s.restore_routes ctx launch in
    let history = s.history_routes ctx launch in
    let adopt_routes = s.adopt_routes ctx adopt in
    let actions, action_routes = s.session_actions ctx store launch in
    s.provide_requests ctx actions;
    let started = ref false in
    let start () =
      if !started then Ok ()
      else begin
        started := true;
        match closing_on_failure (fun () -> s.start actions) with
        | Ok () -> Ok ()
        | Error _ as e ->
            close ();
            e
      end
    in
    { routes = restore @ history @ adopt_routes @ action_routes; start; stop = (fun () -> s.stop actions); close }

type ('ctx, 'store, 'launch, 'adopt, 'built, 'actions, 'listed, 'route) deps = {
  store : unit -> 'store;
  release : 'store -> unit;
  launch : 'ctx -> 'launch;
  adopt : 'ctx -> 'launch -> 'adopt;
  restore : 'ctx -> 'launch -> 'route list;
  history : 'ctx -> 'launch -> 'route list;
  adopt_bound : 'ctx -> 'adopt -> 'route list;
  session_actions_on : 'ctx -> 'store -> 'launch -> 'built;
  routes_of : 'built -> 'route list;
  listed_of : 'built -> 'listed;
  provide : 'ctx -> 'listed -> unit;
  actions_of : 'built -> 'actions;
  start_actions : 'actions -> (unit, string) result;
  stop_actions : 'actions -> unit;
}

let steps_of d =
  {
    open_store = d.store;
    close_store = d.release;
    launch_owner = d.launch;
    adopt_owner = d.adopt;
    restore_routes = d.restore;
    history_routes = d.history;
    adopt_routes = d.adopt_bound;
    session_actions =
      (fun ctx store launch ->
        let built = d.session_actions_on ctx store launch in
        (built, d.routes_of built));
    provide_requests = (fun ctx built -> d.provide ctx (d.listed_of built));
    start = (fun built -> d.start_actions (d.actions_of built));
    stop = (fun built -> d.stop_actions (d.actions_of built));
  }

type ctx = {
  owners : Front_main.owners;
  sw : Eio.Switch.t;
  env : Eio_unix.Stdenv.base;
  lifecycle : Front_lifecycle.t;
  holds : Conversation_holds.t;
}

let production ~(config : Front_env.t) =
  {
    store = (fun () -> Session_action_routes.open_store (Lifecycle_stores.conf_dir config.conf_dir));
    release = Session_request_db.close;
    launch = (fun c -> Lifecycle_routes.launch_owner c.owners ~env:c.env ~config c.lifecycle);
    adopt =
      (fun c launch ->
        Adopt_owner.create ~lifecycle:c.lifecycle ~launch ~sessions:c.owners.sessions ~idle:c.owners.idle ());
    restore = (fun c launch -> Lifecycle_routes.restore_routes ~holds:c.holds c.owners ~lifecycle:c.lifecycle ~launch);
    history =
      (fun c launch ->
        History_owner.routes c.owners ~sw:c.sw ~env:c.env ~config ~lifecycle:c.lifecycle ~launch ~holds:c.holds);
    adopt_bound = (fun c adopt -> Adopt_routes.owner_routes ~sw:c.sw adopt);
    session_actions_on =
      (fun c store launch -> Session_action_routes.with_launch c.owners ~sw:c.sw ~env:c.env ~config ~launch ~store);
    routes_of = (fun w -> w.Session_action_routes.routes);
    listed_of = (fun w -> w.Session_action_routes.listed_requests);
    provide = (fun c -> c.owners.provide_session_requests);
    actions_of = (fun w -> w.Session_action_routes.actions);
    start_actions = Front_session_actions.start;
    stop_actions = Front_session_actions.stop;
  }

let store_owner (config : Front_env.t) : Front_main.store_owner =
  (* the store opened now, before anything else of the process: its owner lock, then the restart barrier *)
  let compose = sequence (steps_of (production ~config)) in
  fun owners ~sw ~env ~config ->
    (* one set of recently started and resuming conversations: the restore's and the History resume's *)
    let holds = Conversation_holds.create ~now:(fun () -> Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9) in
    let c = compose { owners; sw; env; lifecycle = Lifecycle_routes.lifecycle_of ~env ~config; holds } in
    Eio.Switch.on_release sw c.close;
    {
      Front_main.routes = c.routes;
      start =
        (fun () ->
          match c.start () with
          | Ok () -> ()
          | Error message ->
              (* the store is closed already: one line, exit status 1, nothing served *)
              let one_line = String.map (function '\n' | '\r' -> ' ' | c -> c) message in
              prerr_endline ("session-mesh: refusing to start: " ^ one_line);
              exit 1);
      stop = c.stop;
    }

type options = { own_session_actions : bool }

let mesh_web = { own_session_actions = true }

let run ?(argv = Sys.argv) ?(native_dictation = false) options =
  if not options.own_session_actions then Front_main.run ~argv ~native_events:false ~native_dictation ()
  else
    (* every owner of the state the listing serves, and the sign-in group: server.py, behind, keeps none of it
       (MESH_FRONT=1) and checks the credentials mesh-web issues and revokes *)
    Front_main.run ~argv ~extra_native:Lifecycle_routes.extra_native ~native_store_owner:store_owner ~native_listing:true
      ~native_config:true ~native_wake:true ~native_push:true ~native_signin:true ~native_vibe_sweeper:true
      ~native_local_extension:true ~native_events:false ~native_dictation ()
