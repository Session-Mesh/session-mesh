(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The production composition of the session-request store's owner: one
    function that [mesh-web] (when its caller opts in) and the test servers
    call, so the wiring that runs in production is the one the tests start.

    In this order, each step a [let] of its own (a list expression
    [a @ b @ c] evaluates its operands right to left, so the order is never
    left to one; [test/test_front_composition.ml] pins it):

    + the request store opened ({!Session_action_routes.open_store}: the
      owner lock, then the restart barrier; a refused lock ends the process
      with ["session-mesh: refusing to start: ..."] and exit status 1);
    + the launch owner, built once ({!Lifecycle_routes.launch_owner});
    + the adopt owner ({!Adopt_owner.create}: [pending.json] loaded, in the
      calling fibre, before any route or watcher exists);
    + on that launch owner, [POST /api/kill/{name}],
      [POST /api/restore/discard], [POST /api/restore],
      [POST /api/restore/rebind] and [POST /api/new]
      ({!Lifecycle_routes.restore_routes});
    + [POST /api/adopt], which starts the idle watcher
      ({!Adopt_routes.owner_routes});
    + the eight [/api/session-actions/*] routes on the store and the same
      launch owner ({!Session_action_routes.with_launch});
    + the listing's [sessionRequests] read
      ([Front_main.owners.provide_session_requests]);
    + last, {!Front_session_actions.start}: every approved request the store
      holds is scheduled, once.

    {b Trust boundary.} The composition owns the request store and runs the
    approved requests (stops and launches of the owner's agents). Only one
    process may own a configuration directory's store: the store's [flock]
    refuses a second opener ({!Session_request_db}). *)

type 'route composed = {
  routes : 'route list;  (** restore, adopt, then session-action routes *)
  close : unit -> unit;  (** releases the store (its owner lock); idempotent *)
}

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
(** The steps, as parameters so a test can record their order. *)

val sequence : ('store, 'launch, 'adopt, 'actions, 'route) steps -> 'route composed
(** Runs the steps in the order above. A step that raises after the store
    was opened closes it, then the exception goes on. *)

type ('store, 'launch, 'adopt, 'built, 'actions, 'listed, 'route) deps = {
  store : unit -> 'store;  (** {!Session_action_routes.open_store} *)
  release : 'store -> unit;  (** [Session_request_db.close] *)
  launch : unit -> 'launch;  (** {!Lifecycle_routes.launch_owner} *)
  adopt : 'launch -> 'adopt;  (** {!Adopt_owner.create}: loads [pending.json] *)
  restore : 'launch -> 'route list;  (** {!Lifecycle_routes.restore_routes} *)
  adopt_bound : 'adopt -> 'route list;  (** {!Adopt_routes.owner_routes} *)
  session_actions_on : 'store -> 'launch -> 'built;  (** {!Session_action_routes.with_launch} *)
  routes_of : 'built -> 'route list;
  listed_of : 'built -> 'listed;
  provide : 'listed -> unit;  (** [Front_main.owners.provide_session_requests] *)
  actions_of : 'built -> 'actions;
  start_actions : 'actions -> unit;  (** {!Front_session_actions.start} *)
}
(** The functions {!compose} gives {!steps_of}, as parameters so a test
    can check which step calls which. *)

val steps_of :
  ('store, 'launch, 'adopt, 'built, 'actions, 'listed, 'route) deps ->
  ('store, 'launch, 'adopt, 'built, 'route) steps
(** The steps {!compose} runs: each slot of {!steps} on its function of
    [deps] ([start] calls [start_actions] on the actions the session-action
    step built). *)

val compose :
  Front_main.owners ->
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  Route_handler.native composed
(** [sequence (steps_of deps)] on the front's owners: the production
    functions named in {!deps}. *)

val on_listing : Front_main.on_listing
(** {!compose}, its [close] run when [sw] ends. *)

type options = {
  own_session_actions : bool;
      (** own the request store, its eight routes and the lifecycle launch,
          restore, rebind and adopt routes ({!on_listing}), on the native
          listing and configuration owners they need *)
}
(** What [mesh-web] answers itself rather than forwarding to [server.py]. *)

val mesh_web : options
(** [mesh-web]'s default: [own_session_actions = false]. [server.py] opens
    the request store at every start, so a [mesh-web] that owns it cannot run
    beside [server.py] on one configuration directory: it stays off until
    [server.py] no longer opens the store. *)

val run : options -> unit
(** [mesh-web]'s body. With {!mesh_web}, exactly [Front_main.run
    ~native_events:false ()]. With [own_session_actions], also
    [~native_listing], [~native_config] and [~native_on_listing:on_listing]. *)
