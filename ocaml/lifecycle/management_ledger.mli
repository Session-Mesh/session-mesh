(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The management inventory ([management.py]): a bounded, evidence-only
    ledger of the Mesh sessions that one successful PTY-host list showed and
    a later successful list no longer did, and the safe projection the
    management view reads. The ledger file ([management-sessions.json]) holds
    the witnessed identity only: never a command, a folder, a label, a process
    id or an agent payload.

    Only a successful list has authority over the baseline and the ledger: the
    listing is indexed by {!available} or {!unavailable}, and the step that
    witnesses departures ({!Witness.observe}) takes an [available] one only. *)

type json = Yojson.Safe.t

val max_entries : int
val keep_seconds : int

type agent_type = Claude | Codex | Opencode | Copilot | Gemini | Pi | Unknown_agent
type status = Busy | Waiting | Shell | Idle | Unknown_status

module Name = Respawn_snapshot.Name

type stop = {
  name : Name.t;
  created : json;  (** A finite number. *)
  agent_type : agent_type;
  last_status : status;
  observed_stopped_at : json;  (** A finite number. *)
}

type available
type unavailable

(** What the PTY host answered: the Mesh sessions and the external agents of a
    successful list, with the order of that read; or no answer. *)
type _ listing =
  | Listed : { mesh : json list; external_ : json list; order : float option } -> available listing
  | Unavailable : unavailable listing

type row = {
  r_name : Name.t option;
  r_created : json option;
  source : [ `Mesh | `External | `Restart_recovery | `Observed_stop ];
  r_agent_type : agent_type;
  lifecycle : [ `Active | `Lost_recovery | `Stopped_observed ];
  r_status : status;
  time_basis : [ `Created | `Unknown | `Lost_at | `Observed_stopped_at ];
  time : json option;
}

type projection = { observed : bool; sessions : row list }

val projection_to_json : projection -> json
(** The object [management.snapshot] returns. *)

val stops_of_json : json -> stop list
(** The valid stops of a ledger file's content, in file order ([_load]). *)

val ledger_text : stop list -> string
(** The file content: [{"observed_stops": [...], "version": 1}], compact,
    keys sorted. *)

(** The process-local witness baseline: the sessions of the newest successful
    list, the stops witnessed but not yet written, and the order of that
    read. *)
type state

val initial : state

module Witness : sig
  type decision = {
    projection : projection;
    write : stop list option;
        (** The ledger to write, when it differs from the one read. *)
    after_write_ok : state;
    after_write_failed : state;
        (** The state that keeps the whole desired ledger pending, so that
            the next successful list writes it again. *)
  }

  val observe :
    state -> disk:stop list -> available listing -> recovery:json -> now:float -> decision
  (** One successful list ([management.snapshot] with [listed] true).
      {pre [disk] is what the ledger file holds now}
      {post a session of the baseline that the list no longer has, and that
      is neither already in the ledger nor a restart recovery, is a new stop
      at [now]; the list becomes the baseline; a read older than the
      baseline's leaves the baseline and the ledger alone}. *)

  val unavailable : state -> disk:stop list -> unavailable listing -> recovery:json -> now:float -> projection
  (** No answer from the host: the projection only. Neither the baseline nor
      the ledger can change, as the type of the result says. *)
end

(** The ledger file, as the store a deployment gives. *)
module type STORE = sig
  type t

  val with_lock : t -> (unit -> 'a) -> 'a
  (** Serialises one snapshot within the process (Python's [_lock]). *)

  val read : t -> string option
  (** The content; [None] when there is none or it cannot be read. *)

  val write : t -> string -> (unit, string) result
  (** Atomic replacement. *)
end

module Make (S : STORE) : sig
  type t

  val create : S.t -> t

  val snapshot : t -> 'a listing -> recovery:json -> now:float -> projection
  (** [management.snapshot]: read the ledger, decide, write when needed. *)
end
