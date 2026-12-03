(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The History routes on the front's owners: [GET /api/history],
    [GET /api/history/search], [GET] and [DELETE /api/history/{agent}/{sid}]
    ({!History_routes}) and [POST /api/history/resume] ({!History_resume}),
    on one History owner ({!History_web}) per process.

    - Liveness ([live_where(sid, agent)]): a round of the native listing
      producer ([Front_main.owners.sessions_held], [sessions()] with no lock
      argument), so a conversation that only a hook reported, or that the
      History index guessed ([history_cwd]), is live, as in [server.py]. A
      [DELETE] takes the organisation lock around it; a resume runs it under
      the restore and organisation locks it already holds.
    - The launch is the launch owner's ({!Launch_owner.new_session}): the
      launch settings (workspace roots), the account contexts and the
      identity claim of [/api/new], [/api/restore], the adopt and the
      session actions, read at each launch. The resume line is
      [shlex.join(agentmcp.inject(agent, resumeargs.resume_argv(agent, [], sid)))]
      ({!Launch_resume.resume_argv}, {!Launch_inject.inject}); a Pi
      conversation is resumed from its one existing transcript
      ({!Restore_launch.pi_session_path}).
    - The locks are the process's ({!App_locks}); the recently started and
      resuming conversations ([holds]) are the restore owner's set
      ({!Restore_owner.create}).
    - The listing producer gets [history.newest_for] from this owner's index
      ([_apply_history_identity]).

    {b Trust boundary.} A resume starts an agent process for a conversation
    named by the browser. The checks are [server.py]'s: the route's class
    ([Owner], the route registry), the agent and the id
    ([respawn.AGENT_TYPES], [SID_RE]), the account alias, the conversation
    indexed (or read from a transcript under the account's own folder, the
    folder the accounts program names), its folder existing, then the launch
    owner's checks (workspace roots, the account context revision, the
    conversation claim), never two agents on one conversation (the
    liveness, [HIST_RESUMING], the recently restored conversations). *)

val routes :
  Front_main.owners ->
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  lifecycle:Front_lifecycle.t ->
  launch:Launch_owner.t ->
  holds:Conversation_holds.t ->
  Route_handler.native list
(** The five routes, on a History owner created and started here (its scan
    on [sw], shut down when [sw] ends), after giving the listing producer its
    [history.newest_for]. *)

(** {1 For the tests} *)

val live_of_listing :
  Front_state.listing -> agent:string -> sid:string -> Yojson.Safe.t option
(** [live_where]'s choice in a listing: the mesh rows, then the external
    terminals, whose [agent.session_id] is [sid] and [agent.type] is
    [agent]; a reported identity is preferred to a guessed one
    ([min(found, key=_guessed_identity)]). *)
