(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The History routes answered on the front's History owner
    ({!Front_history}), of the [Owner] class: [GET /api/history]
    ([api_history]), [GET /api/history/search] ([api_history_search]),
    [GET /api/history/{agent}/{sid}] ([api_history_detail]) and
    [DELETE /api/history/{agent}/{sid}] ([api_history_delete]). Each makes
    [server.py]'s checks in its order and writes aiohttp's bodies.

    The default [mesh-web] does not bind them (see {!Front_main.run}):
    [server.py], which runs unmodified behind the front, starts its own scan
    at startup, writes the same [history.json] and feeds its own
    [mesh-history] database, and its session listing reads its own index
    ([newest_for]). A second index in the front would be a second writer of
    the cache and of the database, and [server.py]'s index, which only its
    History routes refresh, would go stale for the listing. They are bound
    with the listing, by the production composition ([History_owner] in
    [web/lifecycle]).

    [POST /api/history/resume] is {!History_resume}'s: it starts a session
    (the launch path of [/api/new]), under the process's restore and
    organisation locks.

    [GET /api/history] and the detail first give the History owner the config
    folders of the native account profiles ([_sync_history_roots]), and the
    detail adds [accounts] and [in_default_account] ([_history_accounts]). *)

type live = { host : string option }
(** Where a conversation runs ([live_where]): the session's [host] field. *)

type live_where = Mesh_history_state.Agent.t -> Front_history.Sid.t -> live option
(** [live_where(sid, agent)] under the organisation lock: the session
    listing's, which whoever binds the routes supplies (a round of the native
    listing producer, taken under that lock, in the production
    composition). *)

type backends = {
  history : Front_history.t;
  registry : string;  (** [<conf dir>/conversation-names.json] *)
  live_where : live_where;
  accounts : History_accounts.t;
      (** the native account profiles' folders, {!History_accounts.none}
          without the native profile mode *)
  search :
    string list ->
    (string list, Front_history.literal_error) result;
      (** {!Front_history.literal_search} with the process manager *)
  blocking : 'a. (unit -> 'a) -> 'a;  (** a system thread *)
}

val routes : backends -> Route_handler.native list
(** The four routes, in the registry's order. *)

val detail_or_refusal :
  Front_history.t ->
  Mesh_history_state.Agent.t ->
  Front_history.Sid.t ->
  ((string * Yojson.Safe.t) list, Json_api.reply) result
(** [history_detail]: the detail of a conversation, or the refusal
    [server.py] raises (503 while the index is being built and the scan does
    not end in 10 s, 404 when it is not indexed). *)

(** {1 For the tests} *)

val names_gen : Yojson.Safe.t -> string
(** The first 16 hexadecimal digits of the SHA-256 of
    [json.dumps(entries, sort_keys=True, ensure_ascii=False,
    separators=(",", ":"))]. *)

val live_refusal : Mesh_history_state.Agent.t -> live -> Json_api.reply
(** DELETE's 409 for a conversation that runs in a session. *)

val merge : (string * Yojson.Safe.t) list -> (string * Yojson.Safe.t) list -> (string * Yojson.Safe.t) list
(** [{**a, **b}]: a key of [b] already in [a] keeps [a]'s place. *)
