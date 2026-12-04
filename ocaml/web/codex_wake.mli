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
    rollout open; never a guess), the session environment
    ([ptyhost.clean_env]), and the process ([codex queue --thread <uuid>
    --message <fixed text>], in a session of its own from [/], killed as a
    group at the time or output limit).

    Off when [MESH_CODEX_QUEUE_WAKE=0] at startup (on otherwise): the state file is then
    neither read nor written and a Codex session stays [wake_unsupported].

    {b Runtime-only:} the process runs in a system thread ([blocking]), so the
    front's other fibers keep running for its up to 60 s. *)

type t

type deps = {
  conf_dir : string;
  getenv : string -> string option;  (** read at {!create} and for the environment *)
  host_list : unit -> Yojson.Safe.t option;
      (** the host's [list], [None] when it is not a valid list *)
  blocking : 'a. (unit -> 'a) -> 'a;
  log : string -> unit;
}

val create : deps -> t

val enabled : t -> bool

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

val clean_env : (string -> string option) -> (string * string) list
(** [ptyhost.clean_env()] without extra names. *)

val which : path:string -> string -> string option
(** [shutil.which(name, path=path)] when absolute. *)
