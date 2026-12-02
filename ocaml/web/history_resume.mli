(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [POST /api/history/resume] ([api_history_resume], [_resume_history]) on the
    front's History owner: the account additions of the History panel (an
    [account] alias whose native profile must hold the transcript), the
    guards that keep a second click from starting a second agent
    ([HIST_RESUMING], the recently restored conversations), and a resume of a
    conversation that is live as a no-op answering the session that runs it.

    {b Boundaries touched.} The route starts a process through the PTY host
    (the launch path of [/api/new]) and chooses the account folder that agent
    runs under. Both stay checked as [server.py] checks them: the class is
    [Owner] (the route registry), the conversation must be indexed (or, for an
    account, read from a transcript in that account's own folder, the folder
    the accounts program names, never one the request spells), and the launch
    is the lifecycle owner's ({!LAUNCH}), which keeps the host's checks of the
    folder, the account context revision and the conversation claim.

    {b Deviations} from [server.py]: the check that a resume is not already in
    progress and the claim of the conversation are one step (in [server.py] an
    [await] sits between them, so two concurrent clicks can both pass); the
    delayed release of the claim runs on the server's switch. *)

(** What the launch owner ({!Front_lifecycle}) gives this route: the launch
    effects of [_resume_history]. Not implemented here: the lifecycle owner's
    [new_session] ({!G7b_session.Make}[.new_session]) satisfies the first
    member, and the others are its launch helpers. *)
module type LAUNCH = sig
  val new_session : G7b_launch.start -> string G7b_error.r
  (** [new_session(...)]: the mesh session name. *)

  val resume_command :
    agent:Mesh_history_state.Agent.t ->
    sid:Front_history.Sid.t ->
    string G7b_error.r
  (** [shlex.join(agentmcp.inject(agent, resumeargs.resume_argv(agent, [], sid)))]. *)

  val pi_transcript :
    sid:Front_history.Sid.t -> root:string option -> string option
  (** [discover.pi_session_path(sid, *roots)]: the one existing transcript of
      the conversation, in the account's [history] folder when given. *)

  val restore_label :
    name:string ->
    agent:Mesh_history_state.Agent.t ->
    sid:Front_history.Sid.t ->
    unit
  (** [_with_last_label]: give the new session the label the owner last gave
      the conversation. It runs under the organisation lock, so it must not
      take it. Whatever fails here is logged, never raised: the agent is
      running. *)
end

type location =
  | Mesh_session of string  (** the name of a session of the mesh *)
  | External_terminal  (** a terminal the mesh did not start *)

type live = {
  location : location;
  host : string option;  (** the session's [host] field *)
  guessed : bool;
      (** its conversation id was guessed from the folder's history
          ([_guessed_identity]) *)
}
(** Where a conversation runs ([live_where(sid, agent)]): a reported id is
    preferred to a guessed one by the caller. *)

type lock = { locked : 'a. (unit -> 'a) -> 'a }
(** A mutual exclusion of the server ([restore_lock], [organisation_lock]),
    owned by the lifecycle owner. *)

type context = {
  history : Front_history.t;
  accounts : History_accounts.t;
  holds : Conversation_holds.t;
  live_where : Mesh_history_state.Agent.t -> Front_history.Sid.t -> live option;
  restore_lock : lock;
  organisation_lock : lock;
  profile_context :
    account:string ->
    agent:string ->
    (G5_aliases.Launch_context.t option, G5_aliases.refusal) result;
      (** [_profile_launch_context(account, agent)] *)
  home : string;  (** [str(Path.home())] *)
  is_dir : string -> bool;  (** [os.path.isdir] *)
  grace : float;  (** [HIST_RESUME_GRACE] *)
  call_later : float -> (unit -> unit) -> unit;
      (** [loop.call_later], on the server's switch *)
  log : string -> unit;
}

val grace_of_env : string option -> float * string option
(** [_history_grace(os.environ.get("MESH_HISTORY_RESUME_GRACE"))]: a finite
    number from 1 to 60, else 20, with the line to log once in that case. *)

val account_unknown : string
(** [ACCOUNT_UNKNOWN]. *)

module Make (L : LAUNCH) : sig
  val resume : context -> string -> G7b_body.reply G7b_error.r
  (** [api_history_resume] on the request's body. *)

  val routes : context -> Route_handler.native list
  (** [POST /api/history/resume] (owner). *)

  val build :
    live_where:
      (Mesh_history_state.Agent.t -> Front_history.Sid.t -> live option) ->
    restore_lock:lock ->
    organisation_lock:lock ->
    holds:Conversation_holds.t ->
    sw:Eio.Switch.t ->
    env:Eio_unix.Stdenv.base ->
    config:Front_env.t ->
    install_dir:string ->
    history:History_web.t ->
    accounts:History_accounts.t ->
    Route_handler.native list
  (** The route on the real effects of the front: the History owner and the
      native account profiles it is given, [mesh-platform]'s launch context,
      [MESH_HISTORY_RESUME_GRACE] (read once, a bad value said on the standard
      output), the folders of the file system. [live_where], the two locks
      and the held conversations are the lifecycle owner's. *)
end

(** {1 The program that gives a profile its launch context} *)

val helper_fetch :
  mgr:_ Eio_unix.Process.mgr ->
  clock:_ Eio.Time.clock ->
  command:string option ->
  env:(string * string) list ->
  conf_dir:string ->
  backend:string ->
  account:string ->
  expected_revision:string option ->
  G5_aliases.context_answer
(** [_accounts_program("launch-context", accounts.json, backend, account)]:
    [command] is [mesh-platform] as [fsutil.helper_command] finds it. *)

val profile_context :
  accounts:History_accounts.t ->
  fetch:
    (backend:string ->
    account:string ->
    expected_revision:string option ->
    G5_aliases.context_answer) ->
  account:string ->
  agent:string ->
  (G5_aliases.Launch_context.t option, G5_aliases.refusal) result
(** {!G5_aliases.profile_launch_context} with no expected revision, in the
    native profile mode of [accounts]. *)
