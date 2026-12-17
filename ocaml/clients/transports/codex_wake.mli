(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The Codex [queue] wake of the dispatcher, for the step where the front owns
    the wakes: [app["codex_wakes"]] ({!Mesh_agent_wake.Codex_queue}, its state
    file [codex-queue-wakes.json]) with the I/O [server.py] gives it: the exact
    conversation of a live Codex incarnation read from [/proc]
    ([_codex_threads]: Codex in the foreground of its terminal, holding its
    rollout open; never a guess), its completed-turn signal from that rollout,
    the session environment ([ptyhost.clean_env]),
    and the process ([codex queue --thread <uuid> --message <fixed text>], in a
    session of its own from [/], killed as a group at the time or output limit).

    {b The target's account.} [codex queue] runs with the Codex home of the
    account the target session was launched under ([meta.account] in the host's
    list): the default account keeps the environment as it is (with [CODEX_HOME]
    only when the server's own environment sets it, as a default launch does);
    an alias gets [CODEX_HOME] set to the folder the declared aliases give it
    ([account_home]). The wake is not offered, and nothing is run, when the
    alias is not declared with a Codex folder, the account is malformed, or the
    rollout the Codex holds open is not under that home (compared once links are
    resolved): a [codex] started by hand under another home is never woken under
    the session's account. Each refusal is logged once per incarnation and
    reason, without any folder.

    The dispatcher keeps a known Codex target eligible while its turn is
    active, including at a permission prompt. The final verification reads a
    bounded complete rollout and runs the queue only before the first turn or
    after all started tasks have a matching completion or abort. An incomplete,
    oversized, or unreadable rollout defers the wake; no attempt is recorded
    until verification succeeds. The dispatcher retries while
    the notice remains pending.

    Off when [MESH_CODEX_QUEUE_WAKE=0] at startup (on otherwise): the state file
    is then neither read nor written and a Codex session stays
    [wake_unsupported].

    {b Runtime-only:} the process runs in a system thread ([blocking]), so the
    front's other fibers keep running for its up to 60 s. *)

type t

type deps = {
  conf_dir : string;
  getenv : string -> string option;  (** read at {!create} and for the environment *)
  host_list : unit -> Yojson.Safe.t option;
      (** the host's [list], [None] when it is not a valid list *)
  blocking : 'a. (unit -> 'a) -> 'a;
  account_home : string -> (string option, [ `Unavailable ]) result;
      (** The Codex folder an account alias declares ([codex_home] of the
          declared aliases, the folder a launch under that alias sets as
          [CODEX_HOME]); [Ok None] for an alias that is not declared or has no
          Codex folder. [Error `Unavailable] keeps the wake pending until
          the account cache is available. Called on the fiber, never in [blocking]. *)
  log : string -> unit;
}

val create : ?inspect_process:(int -> (string * string) option) -> deps -> t
(** The optional trusted OCaml process observation adapter is for controlled
    fixtures. The default checks the real process tree, foreground and exact
    open rollout. Account/home and final rollout-idle checks always follow the
    observation. No environment or request field selects an adapter. *)

val enabled : t -> bool

type refusal = Account_refused | Home_mismatch
type resolution = Exact of string * string option | Refused of refusal | Awaiting

val resolutions_for :
  t -> listed:Yojson.Safe.t list -> live:Yojson.Safe.t list -> (string * float * resolution) list
(** Current exact observations, explicit account/home refusals and discovery
    still in progress. A missing process/rollout remains [Awaiting]; refusals
    are not remembered as permanent readiness decisions across observations. *)

val exact_for :
  t -> listed:Yojson.Safe.t list -> live:Yojson.Safe.t list -> (string * float * string) list
(** [_codex_exact_for]: forgets the attempts of incarnations no longer
    listed, then the conversation UUID of each live Codex incarnation
    ([live]: [_agent_mail_live]'s identities) that can be woken: empty when the
    wake is off or no [codex] is on the sessions' [PATH]. *)

val post : t -> Mesh_agent_wake.request -> wake:Yojson.Safe.t option -> Mesh_agent_wake.reply
(** [CodexQueue.post(message, wake_codex)]. *)

val unconfirmed : t -> (string * float) list
val note_inbox_read : t -> name:string -> created:float -> unit

(** {1 For the tests} *)

val rollout_idle : string -> bool
(** Whether the bounded, complete content of an exact open Codex rollout proves
    that no turn is active. *)

val clean_env : (string -> string option) -> (string * string) list
(** [ptyhost.clean_env()] without extra names. *)

val which : path:string -> string -> string option
(** [shutil.which(name, path=path)] when absolute. *)

val run_queue :
  timeout:float -> binary:string -> thread:string -> environment:(string * string) list -> bool
(** One [codex queue] run: [true] only for exit 0 within [timeout] seconds and
    within the output limit on each stream; otherwise its process group is
    killed. *)

type declared = { folder : string; codex_home : string option }
(** The home an account declares: [folder], the folder the Codex must hold
    its rollout under; [codex_home], the [CODEX_HOME] [codex queue] gets
    ([None]: the environment as it is). *)

val declared_home :
  getenv:(string -> string option) ->
  account_home:(string -> (string option, [ `Unavailable ]) result) ->
  Yojson.Safe.t ->
  (declared, [ `Unavailable | `Refused of string ]) result
(** The declared home of a host list item's [meta.account]; [Error] is the
    reason logged for a refusal, or [`Unavailable] to retry after a transient lookup failure. *)
