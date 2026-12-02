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
    (an approval runs a create, a restart or a settings change; an account
    switch fails before anything is stopped) and the fence recovery (a fence
    with an OpenCode checkpoint fails: its repair is not wired), on
    {!Session_action_effects}.

    Written but not bound: the operator's switch (the profile helper, then
    the approved switch runs), waiting for the switch's execution.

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

val open_store : Lifecycle_stores.conf_dir -> Session_request_db.t
(** [Requests(SESSION_REQUESTS_FILE, retain_terminal=_native_fence_exists)];
    a custody refusal ends the process with
    ["session-mesh: refusing to start: <reason>"] (exit status 1), as
    server.py's [SystemExit]. *)

val extra_native : Front_main.extra_native
(** {!routes} on a {!Front_session_actions.t} built from the server's
    configuration, the store opened now and closed with the server's switch,
    the pending effects {!Front_session_actions.Unwired}, and no approved
    request scheduled ({!Front_session_actions.start} is not called). *)

val with_launch :
  Front_main.owners ->
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  launch:Launch_owner.t ->
  Route_handler.native list
(** {!extra_native}'s routes, [GET /api/session-actions/@self/accounts] on
    the listing owners' alias cache ([owners.view_accounts]), [GET] and
    [POST /api/session-actions/@self/request], the owner's decision
    ([POST /api/session-actions/{request_id}/decision]) and the fence
    recovery ([POST /api/session-actions/{request_id}/recover-fence]) on
    {!Session_action_effects}: the listing's describer and alias cache, and
    [launch], the launch owner of [POST /api/new] and [POST /api/restore]
    ({!Lifecycle_routes.restore_routes}), whose [new_session] an approved
    create, restart or settings change calls. An approval schedules the
    execution in the server's switch; the approved requests the store holds
    at start are not scheduled ({!Front_session_actions.start} is not
    called: whether they run at start is the cutover's single-owner
    decision). Use it instead of {!extra_native}, never both: each opens the
    request store. *)
