(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [GET /api/session-actions/@self/accounts] ([api_session_accounts]): the
    account alias the calling session's agent runs under and the declared
    aliases (ids, labels and the agents each serves, never a folder), for the
    mesh-board [session.accounts] tool. The route class is
    [Session_token_only]: the caller is the agent of a live session, named by
    its token alone; the route takes no parameter.

    The alias cache is the server's one ({!View_accounts}, [_ACCOUNTS]): this
    route refreshes it as [declared_accounts()] does and reads it, never a
    second cache. *)

type json = Yojson.Safe.t

(** The account effects the route reads. *)
type accounts = {
  declared_accounts : unit -> unit;
      (** [await declared_accounts()]: the aliases read again when their files
          changed; a refused file is the cache's state, not a failure. *)
  cache : unit -> Front_config.accounts;  (** [_ACCOUNTS] after it *)
  native_profile_mode : unit -> bool;  (** [_native_profile_mode()] *)
}

val of_view : View_accounts.t -> accounts
(** The effects on the server's alias cache. *)

val default_account : json
(** [DEFAULT_ACCOUNT]: [{"id": "default", "label": "Default account",
    "claude": true, "codex": true}]. *)

val file_state : Front_config.accounts_file -> string
(** [_ACCOUNTS["file"]]: ["absent"], ["refused"] or ["ok"]. *)

val answer : accounts -> source:json -> raw:json -> json G7b_error.r
(** The body for the session [raw] (the host's row) whose agent identity is
    [source] ([_agent_mail_context]'s): [agent], [switch_qualified]
    ([_native_switch_available], Linux), [accounts_file], [current] and
    [accounts], in this key order, after [declared_accounts()]. *)

val for_source : Front_session_actions.t -> accounts -> source:json -> G7b_body.reply G7b_error.r
(** What follows the agent's identity: the host's list read again, the
    session found there by name and creation time (a 409 "Requesting session
    replaced" when it is gone), then {!answer}. *)

val handle :
  Front_session_actions.t ->
  accounts ->
  Front_session_actions.agent ->
  G7b_action_routes.request ->
  G7b_body.reply G7b_error.r
(** [api_session_accounts], in its order: a query (any pair) is a 400 ("This
    route takes no parameter"); a token whose session is not a live agent
    session a 403; a session no longer listed under the token's creation time
    a 409 ("Requesting session replaced"); then the answer, [no-store]. *)
