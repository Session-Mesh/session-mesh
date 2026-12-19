(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The body of [mesh-web]: read the environment, listen, admit, dispatch. *)

type extra_native =
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  Route_handler.native list
(** More native routes, built once the server's switch and environment exist
    (the test servers of the route groups bound outside [mesh-web]). *)

type history_resume =
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  install_dir:string ->
  history:History_web.t ->
  accounts:History_accounts.t ->
  Route_handler.native list
(** The routes that start from the History owner and the native account
    profiles ({!History_resume}), built beside the four History routes. *)

type owners = {
  hub : Front_state.t;
  describe : prune:bool -> Yojson.Safe.t list -> Yojson.Safe.t list;
      (** the listing producer's [_describe_with_hooks] *)
  files : Listing_files.t;  (** the producer's files: the identity registry *)
  sessions : unit -> Front_state.listing;
      (** [sessions()]: one round of the producer the hub runs, on a fresh host
          read; it takes the organisation lock (never call it under it) and may
          raise *)
  sessions_held : unit -> Front_state.listing;
      (** [sessions()] for a caller that already holds the organisation lock
          ([live_where]): a round of the same producer whose records are made
          on its own read, without taking the lock; it may raise *)
  provide_session_requests : (unit -> Yojson.Safe.t option) -> unit;
      (** gives the listing producer its [sessionRequests] read (the owner of
          the request store calls it once; until then the listing has none) *)
  provide_history_newest : Listing_routes.newest_for -> unit;
      (** gives the listing producer [history.newest_for] for
          [_apply_history_identity] (the owner of the History index calls it
          once; until then the listing guesses no conversation) *)
  mail : Mesh_agent_mail.t;  (** the process's mailbox *)
  has_forge_watches : Mesh_mail_ids.Identity.t -> bool;
  transfer_forge_watches : old_:Mesh_mail_ids.Identity.t -> new_:Mesh_mail_ids.Identity.t -> (unit, Mesh_watch_store.error) result;
      (** Transfer durable watch decisions after verified session restoration. *)
      (** Durable restore intent is needed when this incarnation has watch state,
          or that state cannot be checked. *)
  config_hub : Front_config.t;  (** launch settings, options, the write lock *)
  view_accounts : View_accounts.t;  (** the alias cache ([declared_accounts]) *)
  accounts : G5_accounts_front.t;  (** the profile helper's queue *)
  configuration : Config_routes.t option;  (** with [native_config] only *)
  install_dir : string;
  idle : Listing_idle.t;
      (** the listing's [pending] and [moved]: the owner of [POST /api/adopt]
          publishes them *)
}
(** The owners a route on the listing reuses: one instance each per process,
    never a second cache or queue. *)

type on_listing = owners -> extra_native
(** More native routes that need the state hub and the listing producer's
    [_describe_with_hooks] ({!Front_listing_wiring.start}): built only with
    [native_listing]; given without it, the server refuses to start. *)

type owned = {
  routes : Route_handler.native list;  (** bound after [native_on_listing]'s *)
  start : unit -> unit;
      (** run once, as the very last step before serving: after the routes,
          the authentication and the terminals are built and the SIGTERM
          handler is set; it may end the process (one line, exit status 1). A
          SIGTERM received while it runs is kept: the server stops as soon
          as it returns *)
  stop : unit -> unit;
      (** run on SIGTERM, bounded ({!bounded_stop}): if it has not returned
          within 10 s the process exits with status 1 *)
}
(** What the owner of the session-request store adds to the front. *)

val bounded_stop :
  clock:_ Eio.Time.clock -> limit:float -> (unit -> unit) -> [ `Stopped | `Timed_out ]
(** [bounded_stop ~clock ~limit stop] runs [stop], cancelled after [limit]
    seconds ([`Timed_out]). The bound holds only when [stop] waits
    cancellably (a promise, not a system thread of its own): the work it
    waits for may still run after it. *)

type store_owner =
  owners -> sw:Eio.Switch.t -> env:Eio_unix.Stdenv.base -> config:Front_env.t -> owned
(** Built on the listing's owners, as {!on_listing}. *)

val run :
  ?argv:string array ->
  ?extra_native:extra_native ->
  ?native_on_listing:on_listing ->
  ?native_store_owner:(Front_env.t -> store_owner) ->
  ?native_listing:bool ->
  ?native_history:History_routes.live_where ->
  ?native_history_resume:history_resume ->
  ?native_wake:bool ->
  ?native_push:bool ->
  ?push_listing:(unit -> Yojson.Safe.t option) ->
  ?session_info_providers:Session_info_route.session Mesh_connector_host.Session_info.provider list ->
  ?native_config:bool ->
  ?native_signin:bool ->
  ?native_dictation:bool ->
  ?native_vibe_sweeper:bool ->
  ?native_local_extension:bool ->
  native_events:bool ->
  unit ->
  unit
(** [native_events]: also answer [POST /api/event] on a state hub
    ({!State_routes.event_routes}). [mesh-web] passes [false]; only the test
    servers of [web/test] pass [true]. [native_listing] (false by default): the
    hub runs the native listing producer and answers [GET /api/sessions] and
    [POST /api/event] ({!Front_listing_wiring}). [native_config] (false by
    default): also answer the four [/api/config] writes on the configuration
    owner ({!Config_routes}).

    [native_history]: also answer the four History routes on a History owner
    ({!History_routes}), with this liveness check for DELETE.
    [native_history_resume]: with it, also the routes this builds on that
    owner ([POST /api/history/resume], {!History_resume}).
    [native_wake] (default [false]): also own the agent mail wakes
    ({!Mail_wake}) and answer {!Mail_routes} on them, with the open queue's
    agent routes ({!Open_routes}). [native_push] (default [false]): answer
    {!Push_routes} on a push owner ({!Push_owner}) with the HTTPS client
    {!Push_https}; with [push_listing] (the listing [sessions()] answers,
    [None] when unreadable) also run the notifier on it ({!Push_watcher}) when
    [MESH_PUSH] is not ["0"]. [native_dictation] (default [false]): start the
    Node worker and bind the six dictation routes to it in a frontend running
    without a Python worker.

    [native_vibe_sweeper] (default [false]): run {!Vibe_sweeper} on the PTY
    host's list, every minute, from the start.

    [native_local_extension] (default [false]): bind the four routes of the
    local session extension ({!Local_extension_routes}) and, when
    [MESH_LOCAL_EXTENSION=1] ({!Front_env.t.local_extension}), serve its socket
    ({!Local_extension_wiring}); a failure to serve it is one line on stderr,
    and the web server runs without it. [mesh-web]'s composition passes
    [true].

    [native_signin] (default [false]): also answer [GET]/[POST /login],
    [POST /api/logout] and [POST /api/logout-all] ({!Signin_routes}); its
    logout-all closes the front's terminal sockets and forgets the
    configuration owner's elevations. It also confirms the new principal
    with the worker when [native_dictation] is enabled. [mesh-web]'s
    composition passes [true] for [native_signin] ({!Front_composition.run}).

    [native_store_owner]: applied to the configuration first, right after
    the environment is read and before any address is bound, any banner is
    printed or any other owner starts (it takes the request store's lock and
    applies its restart barrier, {!Session_request_db.open_store}); the
    {!store_owner} it returns is built on the listing (it needs
    [native_listing]), its {!owned.start} run last and its {!owned.stop} on
    SIGTERM.

    [mesh-web] passes the set {!Front_composition.run} names (its History
    routes are the composition's, not [native_history]); the test servers of
    [web/test] pass their own. *)
