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

    [mesh-web] does not bind them (see {!Front_main.run}): [server.py], which
    runs unmodified behind the front, starts its own scan at startup, writes
    the same [history.json] and feeds its own [mesh-history] database, and its
    session listing reads its own index ([newest_for]). A second index in the
    front would be a second writer of the cache and of the database, and
    [server.py]'s index, which only its History routes refresh, would go stale
    for the listing. They are bound with the listing, at the flip.

    [POST /api/history/resume] is not here: it starts a session (the launch
    path of [/api/new]), under [server.py]'s restore and organisation locks,
    with its recently restored conversations and [HIST_RESUMING]; see
    {!RESUME}. *)

type live = { host : string option }
(** Where a conversation runs ([live_where]): the session's [host] field. *)

type live_where = Mesh_history_state.Agent.t -> Front_history.Sid.t -> live option
(** [live_where(sid, agent)] under the organisation lock: the session
    listing's. The front has no native listing yet: whoever binds the routes
    supplies it. *)

type backends = {
  history : Front_history.t;
  registry : string;  (** [<conf dir>/conversation-names.json] *)
  live_where : live_where;
  search :
    string list ->
    (string list, Front_history.literal_error) result;
      (** {!Front_history.literal_search} with the process manager *)
  blocking : 'a. (unit -> 'a) -> 'a;  (** a system thread *)
}

val routes : backends -> Route_handler.native list
(** The four routes, in the registry's order. *)

(** {1 The resume route, for the step that binds it}

    What [api_history_resume] needs, as an interface for the lifecycle owner
    that implements [new_session] (the launch path of [/api/new]). Not
    implemented and not instantiated here. *)
module type RESUME = sig
  type t

  type refusal =
    | Bad_request  (** [HTTPBadRequest()]: agent or id refused *)
    | In_progress  (** 409 ["Resume already in progress"] *)
    | Just_restored
        (** 409 ["This conversation was just restored: nothing was started"] *)
    | Guessed of { agent : string; host : string option }
        (** 409: the live session's id is only a guess *)
    | Running_elsewhere of { host : string }
        (** 409: running outside the mesh, ["use “Restart” on that terminal"] *)
    | Not_resumable of Mesh_history_state.Agent.t
        (** 409 with [NOT_RESUMABLE_HERE[agent]] (gemini, agy) *)
    | Folder_gone of string  (** 400 ["The session folder no longer exists: …"] *)
    | Pi_transcript_missing  (** 404 ["Pi transcript missing or ambiguous"] *)
    | Launch_failed of { status : int; text : string }
        (** what [new_session] raised *)

  val resume :
    t ->
    agent:Mesh_history_state.Agent.t ->
    sid:Front_history.Sid.t ->
    detail:Yojson.Safe.t ->
    (string, refusal) result
  (** [_resume_history] under [restore_lock] then [organisation_lock], with
      [HIST_RESUMING] held for [MESH_HISTORY_RESUME_GRACE] seconds after a
      start and the conversation remembered as a restore remembers it: the
      mesh session name ([{"id": name}]). *)
end

(** {1 For the tests} *)

val names_gen : Yojson.Safe.t -> string
(** The first 16 hexadecimal digits of the SHA-256 of
    [json.dumps(entries, sort_keys=True, ensure_ascii=False,
    separators=(",", ":"))]. *)

val live_refusal : Mesh_history_state.Agent.t -> live -> Json_api.reply
(** DELETE's 409 for a conversation that runs in a session. *)

val merge : (string * Yojson.Safe.t) list -> (string * Yojson.Safe.t) list -> (string * Yojson.Safe.t) list
(** [{**a, **b}]: a key of [b] already in [a] keeps [a]'s place. *)
