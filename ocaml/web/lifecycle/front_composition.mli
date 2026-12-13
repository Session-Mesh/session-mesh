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
      with ["session-mesh: refusing to start: ..."] and exit status 1). This
      step is the first of the process ({!store_owner}, given to
      [Front_main.run ~native_store_owner]): before any address is bound,
      the banner printed, the listing producer or the configuration owner
      started, or any file written under the configuration directory;
    + then, on the listing's owners: the launch owner, built once
      ({!Lifecycle_routes.launch_owner});
    + the adopt owner ({!Adopt_owner.create}: [pending.json] loaded, in the
      calling fibre, before any route or watcher exists);
    + on that launch owner, [POST /api/kill/{name}],
      [POST /api/restore/discard], [POST /api/restore],
      [POST /api/restore/rebind] and [POST /api/new]
      ({!Lifecycle_routes.restore_routes});
    + the History owner (its index, [history.json], the [mesh-history]
      database, its scan started) and the five History routes:
      [GET /api/history], [GET /api/history/search], [GET] and
      [DELETE /api/history/{agent}/{sid}] and [POST /api/history/resume]
      on the same launch owner, with the restore's set of recently started
      conversations ({!History_owner.routes});
    + [POST /api/adopt], which starts the idle watcher
      ({!Adopt_routes.owner_routes});
    + the eight [/api/session-actions/*] routes on the store and the same
      launch owner ({!Session_action_routes.with_launch});
    + the listing's [sessionRequests] read
      ([Front_main.owners.provide_session_requests]);
    + last, and only when [Front_main] runs {!composed.start} (after every
      other step of the server, just before it serves),
      {!Front_session_actions.start}: every approved request the store holds
      is scheduled, once. A server that exits before that step leaves them
      approved, for the next start. A store that cannot be read fails the
      start: the store closed, one line, exit status 1.

    On SIGTERM, {!composed.stop} ({!Front_session_actions.stop}) cancels the
    running executions and waits for them (bounded by [Front_main]); a
    cancelled execution stays [executing] in the store and the next start's
    barrier reports it [execution_unknown], never run again.

    {b Trust boundary.} The composition owns the request store and runs the
    approved requests (stops and launches of the owner's agents). Only one
    process may own a configuration directory's store: the store's [flock]
    refuses a second opener ({!Session_request_db}). *)

type 'route composed = {
  routes : 'route list;  (** restore, History, adopt, then session-action routes *)
  start : unit -> (unit, string) result;
      (** schedules the approved requests, once (a second call does
          nothing); on [Error] or an exception, the store is closed first *)
  stop : unit -> unit;  (** cancels and awaits the running executions *)
  close : unit -> unit;  (** releases the store (its owner lock); idempotent *)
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
(** The steps, as parameters so a test can record their order. ['ctx] is
    what the steps after the store need and the store's opening must not
    wait for (the listing's owners). *)

val sequence :
  ('ctx, 'store, 'launch, 'adopt, 'actions, 'route) steps -> 'ctx -> 'route composed
(** [sequence s] opens the store at once; applied to a ['ctx], it runs the
    other steps in the order above, except [start], which {!composed.start}
    runs. A step that raises after the store was opened closes it, then the
    exception goes on. *)

type ('ctx, 'store, 'launch, 'adopt, 'built, 'actions, 'listed, 'route) deps = {
  store : unit -> 'store;  (** {!Session_action_routes.open_store} *)
  release : 'store -> unit;  (** [Session_request_db.close] *)
  launch : 'ctx -> 'launch;  (** {!Lifecycle_routes.launch_owner} *)
  adopt : 'ctx -> 'launch -> 'adopt;  (** {!Adopt_owner.create}: loads [pending.json] *)
  restore : 'ctx -> 'launch -> 'route list;  (** {!Lifecycle_routes.restore_routes} *)
  history : 'ctx -> 'launch -> 'route list;  (** {!History_owner.routes} *)
  adopt_bound : 'ctx -> 'adopt -> 'route list;  (** {!Adopt_routes.owner_routes} *)
  session_actions_on : 'ctx -> 'store -> 'launch -> 'built;  (** {!Session_action_routes.with_launch} *)
  routes_of : 'built -> 'route list;
  listed_of : 'built -> 'listed;
  provide : 'ctx -> 'listed -> unit;  (** [Front_main.owners.provide_session_requests] *)
  actions_of : 'built -> 'actions;
  start_actions : 'actions -> (unit, string) result;  (** {!Front_session_actions.start} *)
  stop_actions : 'actions -> unit;  (** {!Front_session_actions.stop} *)
}
(** The functions {!store_owner} gives {!steps_of}, as parameters so a test
    can check which step calls which. *)

val steps_of :
  ('ctx, 'store, 'launch, 'adopt, 'built, 'actions, 'listed, 'route) deps ->
  ('ctx, 'store, 'launch, 'adopt, 'built, 'route) steps
(** Each slot of {!steps} on its function of [deps] ([start] and [stop] call
    [start_actions] and [stop_actions] on the actions the session-action
    step built). *)

val store_owner : Front_env.t -> Front_main.store_owner
(** [sequence (steps_of deps)] on the production functions named in
    {!deps}: the store opened when applied to
    the configuration, the rest on the front's owners, {!composed.close} run
    when the server's switch ends. Its [start] prints
    ["session-mesh: refusing to start: <reason>"] and exits with status 1
    when {!composed.start} fails. *)

type options = {
  own_session_actions : bool;
      (** own the request store, its eight routes and the lifecycle launch,
          restore, rebind and adopt routes and the five History routes
          ({!store_owner}), on the native listing and configuration owners
          they need *)
}
(** What [mesh-web] answers itself rather than forwarding to [server.py]. *)

val mesh_web : options
(** [mesh-web]'s default: [own_session_actions = true]. [server.py] behind
    the front ([MESH_FRONT=1] with [MESH_FRONT_OWNS_STATE=1], which says
    so) no longer opens the request store, nor runs
    the approved requests, the idle watcher ([pending.json]), the snapshot
    loop, the agent wakes, the push notifier or the History index:
    [mesh-web] is their only owner. It also runs the sweeper of the Vibe hooks directories ({!Vibe_sweeper}), which
    [server.py] keeps running until it is removed. [mesh-web] also answers the sign-in
    group ([GET]/[POST /login], [POST /api/logout], [POST /api/logout-all],
    {!Signin_routes}): it is the only process that raises the cookie
    generation while it runs, and its logout-all closes its terminal sockets
    and forgets its configuration owner's elevations. With [native_dictation],
    [mesh-web] also serves the dictation routes and supervises the worker.
    Behind that composition, [server.py] keeps the six dictation routes
    available on its socket with dictation disabled, and checks their
    requests against the master token and the generation file. A [server.py]
    started on its own, or behind a front without [MESH_FRONT_OWNS_STATE],
    still owns all of them; the two are never run on one configuration directory (the store's
    lock refuses the second opener). *)

val run : ?argv:string array -> ?native_dictation:bool -> options -> unit
(** [mesh-web]'s body. [native_dictation] is passed to {!Front_main.run} and
    defaults to false. With [own_session_actions] ({!mesh_web}):
    [Front_main.run] with [~extra_native:Lifecycle_routes.extra_native]
    ([POST /api/organize], [GET /api/restore/rebind]), [~native_listing],
    [~native_config], [~native_wake], [~native_push] (its notifier on the
    native listing), [~native_signin] and [~native_store_owner:store_owner]. Without it,
    [Front_main.run ~native_events:false ~native_dictation ()]: all of those routes
    forwarded, to a [server.py] that owns their state. *)
