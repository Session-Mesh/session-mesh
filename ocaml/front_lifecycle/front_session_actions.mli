(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The session-action routes of server.py ([G7b_action_routes]) and the
    execution of an approved action ([G7b_session_actions]) on the front's
    effects:

    - the request store: {!Session_request_db} on
      [session-requests.sqlite3], each call in a system thread;
    - the application's tasks ([app["session_action_tasks"]]): one fibre per
      request id, under the server's switch, so that a disconnected caller
      neither cancels nor replays an action;
    - [app["session_action_recovery_lock"]]: an {!Eio.Mutex.t};
    - the PTY host ({!G7b_host.HOST}), the fence evidence files, the clock;
    - the agent's identity: the session of its token ([Auth.agent_session])
      checked against the host's list as [_agent_mail_context] does.

    The effects that have no native implementation yet are a parameter
    ({!PENDING}): the session listing ([_describe_with_hooks]), the launch
    and relaunch effects, the account and settings programs, the profile
    helper, flow events and the OpenCode checkpoint repair. *)

type json = Yojson.Safe.t

module type PENDING = sig
  include G7b_switch.ENV
  (** Its [host] and [list] are not used: the front's own host is. *)

  val control_status : json -> json G7b_error.r
  (** [_session_control_status] (the listing, the settings program). *)

  val launch_options : unit -> string * (string -> string list G7b_error.r)
  (** [AGENT_OPTIONS_REVISION or ""] and [stored_options], from one reading of
      the launch options (the decision of a create). *)

  val profiles_list : unit -> json option G7b_error.r
  (** [_profile_run("operator-switch", "profiles.list")]'s envelope. *)

  val proc_start : json -> json G7b_error.r
  (** [discover.proc_start]. *)

  val recover_opencode_checkpoint : json -> json -> unit G7b_error.r
  (** [_recover_opencode_checkpoint] of a checkpoint that exists (without one
      it does nothing, natively). *)

  val flow_record : json -> unit G7b_error.r
  (** [_flow_record] (flow events). *)
end

module Unwired (H : G7b_host.HOST) : PENDING with type context = json and type lease = unit
(** Every effect fails closed: [Crash "not wired natively: <name>"] (a value
    that is not a result raises {!G7b_py.Crash}, which the libraries turn
    into the same failure). Reachable only from a route that stays
    forwarded; the routes bound with it never call one. *)

type t
(** One per server: the store, the tasks, the recovery lock. *)

val create :
  sw:Eio.Switch.t ->
  clock:_ Eio.Time.clock ->
  pty:(module Pty_client.TRANSPORT) ->
  conf_dir:Lifecycle_stores.conf_dir ->
  store:Session_request_db.t ->
  pending:((module G7b_host.HOST) -> (module PENDING)) ->
  t
(** {post} nothing scheduled: {!start} runs the approved requests. *)

val create_on_host :
  sw:Eio.Switch.t ->
  sleep:(float -> unit) ->
  host:(module G7b_host.HOST) ->
  conf_dir:Lifecycle_stores.conf_dir ->
  store:Session_request_db.t ->
  pending:((module G7b_host.HOST) -> (module PENDING)) ->
  t
(** {!create} on a host already made (the tests' scripted one). *)

val run_scheduled : t -> string -> json G7b_error.r
(** [await asyncio.shield(_schedule_session_action(app, id))]: the task of
    the request (one per id, under the server's switch), its outcome
    awaited; a cancelled caller does not cancel it. *)

val start : t -> (unit, string) result
(** [start_session_actions]: schedule every approved request. Called only
    where the execution's effects are real ([pending] is not {!Unwired}):
    otherwise an approval server.py would run fails here. [Error] (nothing
    scheduled) when the store cannot be read: as server.py, whose
    [on_startup] exception ends the start, the caller must not serve. *)

val stop : t -> unit
(** [stop_session_actions]: every running task is cancelled, then awaited;
    no task is scheduled after it. A cancelled execution never reaches
    [finish]: its row stays as the store holds it ([executing] once begun,
    and the next {!Session_request_db.open_store} reports it
    [execution_unknown]; never run again), as server.py, which re-raises the
    task's [CancelledError]. Each cancelled task logs one line. Returns once
    every task ended; a task inside a store statement ends when the
    statement returns. *)

val store : t -> Session_request_db.t

val retain_terminal : Lifecycle_stores.conf_dir -> string -> bool
(** [_retain_terminal_safely(_native_fence_exists)]: the fence evidence of
    the request exists, or it cannot be told (logged, then retained). *)

type owner = Mesh_server_auth.Auth.owner Mesh_server_auth.Auth.request
type browser = Mesh_server_auth.Auth.browser_owner Mesh_server_auth.Auth.request
type agent = Mesh_server_auth.Auth.agent Mesh_server_auth.Auth.request

val agent_source : t -> agent -> (Mesh_server_auth.Session_token.live * json) G7b_error.r
(** [_agent_mail_context]: the [{"id", "created", "agent"}] identity of the
    token's session among the host's live agent sessions; a 403 ("Only agent
    sessions can use messaging") for a session that is not one. *)

val list : t -> json list G7b_error.r
(** [await host({"op": "list"})] on the front's own host. *)

(** The handlers, each typed by the proof of its route's class. [same_origin]
    is [same_origin(request)] for the browser's routes. *)

val request : t -> agent -> G7b_action_routes.request -> G7b_body.reply G7b_error.r
(** GET and POST [/api/session-actions/@self/request]. *)

val claim : t -> owner -> G7b_action_routes.request -> G7b_body.reply G7b_error.r
val decision : t -> owner -> G7b_action_routes.request -> G7b_body.reply G7b_error.r
val recover_fence : t -> owner -> G7b_action_routes.request -> G7b_body.reply G7b_error.r

val operator_switch :
  t -> browser -> same_origin:bool -> G7b_action_routes.request -> G7b_body.reply G7b_error.r

val operator_restart :
  t -> browser -> same_origin:bool -> G7b_action_routes.request -> G7b_body.reply G7b_error.r

val operator_switch_status :
  t -> browser -> same_origin:bool -> G7b_action_routes.request -> G7b_body.reply G7b_error.r
