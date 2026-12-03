(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The session-action routes ([/api/session-actions/*]) answered by the
    front on {!Front_session_actions}.

    Bound (in the test servers only, as the other lifecycle routes):
    [POST /api/session-actions/{request_id}/claim] (owner) and
    [GET /api/session-actions/operator/switch/{request_id}] (the owner's
    browser): every branch of both runs on a real effect, the request store.
    With the listing's owners and a launch owner ({!with_launch}) also: for
    an agent session's token, [GET /api/session-actions/@self/accounts]
    ({!Session_self_accounts} on the server's alias cache) and [GET] and
    [POST /api/session-actions/@self/request]; for the owner, the decision
    (an approval runs a create, a restart, a settings change or an account
    switch, OpenCode's included) and the fence recovery (an OpenCode
    checkpoint is repaired or abandoned), on {!Session_action_effects}, and
    the owner's browser's account switch
    ([POST /api/session-actions/operator/switch]: the snapshot checked
    against the PTY host's list, the listing, [discover.proc_start] and the
    profile helper's listing, then the request created, claimed and approved
    at once, and its execution scheduled).

    {b pre} the proof of the route's class: a handler is reachable only
    through {!Route_handler.binding}.
    {b post} aiohttp's answer ({!Lifecycle_routes.respond}). *)

val to_request :
  Route_handler.context -> body:string -> request_id:string option -> G7b_action_routes.request
(** [request.method], [request.query] (yarl's pairs, in order), the headers,
    the body as read and [request.match_info]. *)

val request_id : prefix:string -> suffix:string -> Http.Request.t -> string option
(** [request.match_info["request_id"]]: the decoded path between [prefix]
    and [suffix] (the route already matched it). *)

val claim : Front_session_actions.t -> Front_session_actions.owner Route_handler.handler
val operator_switch_status : trust_proxy:bool -> Front_session_actions.t -> Front_session_actions.browser Route_handler.handler

(** {1 Handlers} *)

val request : Front_session_actions.t -> Front_session_actions.agent Route_handler.handler
val decision : Front_session_actions.t -> Front_session_actions.owner Route_handler.handler
val recover_fence : Front_session_actions.t -> Front_session_actions.owner Route_handler.handler
val operator_switch : trust_proxy:bool -> Front_session_actions.t -> Front_session_actions.browser Route_handler.handler

val routes : trust_proxy:bool -> Front_session_actions.t -> Route_handler.native list
(** The bound routes: claim and the operator's switch status. *)

val store_owned_status : int
(** 75 (EX_TEMPFAIL): the exit status of a start refused because another process owns the store
    (its lock is held), apart from every other start failure (status 1). [server.py] exits with the
    same status ([STORE_OWNED_STATUS]). *)

val open_store : Lifecycle_stores.conf_dir -> Session_request_db.t
(** [Requests(SESSION_REQUESTS_FILE, retain_terminal=_native_fence_exists)];
    a custody refusal ends the process with
    ["session-mesh: refusing to start: <reason>"] (exit status 1, or
    {!store_owned_status} when another process holds its lock), as
    server.py's [SystemExit]. *)

val extra_native : Front_main.extra_native
(** {!routes} on a {!Front_session_actions.t} built from the server's
    configuration, the store opened now and closed with the server's switch,
    the pending effects {!Front_session_actions.Unwired}, and no approved
    request scheduled ({!Front_session_actions.start} is not called). *)

type with_launch = {
  actions : Front_session_actions.t;
      (** the requests' owner: {!Front_session_actions.start} is the caller's *)
  routes : Route_handler.native list;
  listed_requests : unit -> Yojson.Safe.t option;
      (** the listing's [sessionRequests] read: the pending requests of the
          store as {!Session_action_effects.listed_requests} shows them
          ([None], logged, when a read fails) *)
}

val with_launch :
  Front_main.owners ->
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  launch:Launch_owner.t ->
  store:Session_request_db.t ->
  with_launch
(** On [store], already opened by the caller ({!open_store}), who closes it:
    {!extra_native}'s routes, [GET /api/session-actions/@self/accounts] on
    the listing owners' alias cache ([owners.view_accounts]), [GET] and
    [POST /api/session-actions/@self/request], the owner's decision
    ([POST /api/session-actions/{request_id}/decision]), the fence
    recovery ([POST /api/session-actions/{request_id}/recover-fence]) and
    the operator's switch ([POST /api/session-actions/operator/switch]) on
    {!Session_action_effects}: the listing's describer and alias cache, and
    [launch], the launch owner of [POST /api/new] and [POST /api/restore]
    ({!Lifecycle_routes.restore_routes}), whose [new_session] an approved
    create, restart or settings change calls. An approval (the owner's
    decision, or the operator's switch, approved as it is created) schedules
    the execution in the server's switch. It neither schedules the approved
    requests the store holds at start nor gives the listing its read: the
    composition does both, in its order ({!Front_composition}). Use it
    instead of {!extra_native}, never both on one configuration directory. *)
