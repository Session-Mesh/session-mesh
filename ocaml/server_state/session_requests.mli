(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Durable-in-spirit, incarnation-scoped requests for owner-approved session
    actions: the pure state machine of [sessionrequests.py].

    The store holds intent, never authority: a session creates and reads its own
    requests, a browser must hold a short lease before it decides, and an
    interrupted execution becomes explicit ([Execution_unknown]), never
    replayed. This module is the state machine only: the rows live in an
    immutable value, there is no SQLite, no clock and no randomness. The caller
    passes the time of the operation, the fresh request id and the fresh lease
    secret. Persisting {!t} (and the transaction around each call) is the
    caller's job; the Python store maps each call to one [BEGIN IMMEDIATE]
    transaction, and so does the contract below.

    Every operation returns the next store. Two outcomes keep the PREVIOUS
    store: {!create} when it fails inside the transaction (the Python
    [ValueError] rolls back the pruning done at its start: a known quirk), and
    the validation errors raised before any transaction ({!claim}).

    Invariants (by construction unless noted):
    - a row's state is one closed variant; [Claimed] carries its lease;
    - an approved [Create] always carries its launch-option snapshot
      ({!approval}); a [Create] cannot be [Plain]/[Settings]/[Native]
      (runtime-checked in {!decide} only: the row's action is a separate field);
    - at most [max_active] non-terminal rows, [max_active_per_source] per source
      (checked by {!create});
    - terminal history is bounded by [max_terminal] among rows the retention
      predicate does not protect;
    - ids and secrets are abstract values built from validated tokens. *)

val max_active : int
val max_active_per_source : int
val max_terminal : int
val ttl : float
val claim_ttl : float

module Request_id : sig
  type t

  val of_token : string -> t option
  (** 24 characters of the URL-safe alphabet ([token_urlsafe(18)]). *)

  val to_string : t -> string
end

module Lease_secret : sig
  type t

  val of_token : string -> t option
  (** 32 characters of the URL-safe alphabet ([token_urlsafe(24)]). *)

  val to_string : t -> string
end

module Tab_nonce : sig
  type t

  val of_string : string -> t option
  (** Exactly 32 lowercase hexadecimal characters. Routing metadata, not
      authority. *)

  val to_string : t -> string
end

module Account : sig
  type t

  val of_string : string -> t option
  (** An account alias id or ["default"]: 1 to 32 of [a-z0-9-]. *)

  val to_string : t -> string
  val is_default : t -> bool
end

module Source : sig
  type t
  (** The authenticated incarnation that creates and reads a request: an object
      with [id], [created] and [agent], and any other fields the server supplies
      (kept for the exact-equality quota rule). *)

  val of_yojson : Yojson.Safe.t -> t option
  val agent : t -> string

  val to_yojson : t -> Yojson.Safe.t
  (** Keys sorted, as stored. *)
end

type error =
  | Invalid_request_fields
  | Invalid_session_action
  | Invalid_account
  | Account_switch_unavailable
  | Same_account
  | Pi_binding_required
  | Opencode_binding_required
  | Invalid_switch_binding
  | Invalid_opencode_switch_binding
  | Only_switch_names_account
  | Only_switch_has_binding
  | Invalid_model
  | Settings_need_conversation
  | Settings_only_model_or_effort
  | Unsupported_effort
  | Specify_model_or_effort
  | Only_settings_selects_effort
  | Unknown_preset
  | Owner_only_preset of string
  | Invalid_name
  | Resume_current_only
  | Resume_unsupported
  | Switch_already_pending
  | Too_many_active
  | Too_many_for_source
  | Duplicate_id
      (** the fresh id is already taken: Python raises [sqlite3.IntegrityError]
          (not a [ValueError]) and keeps the stored row *)
  | Invalid_tab_identity

val error_message : error -> string
(** The text of the Python [ValueError]. *)

type t

val empty :
  ?retain_terminal:(Request_id.t -> bool) -> ?max_terminal:int -> unit -> t
(** [retain_terminal] protects a terminal result from expiry and from the budget
    (default: nothing). A caller whose check can fail must answer [true] on
    failure (Python: "Inaccessible evidence must retain the result").
    [max_terminal] defaults to {!max_terminal}. *)

type public_state =
  | Pending
  | Claimed
  | Approved
  | Executing
  | Rejected
  | Completed
  | Failed
  | Execution_unknown

type view = {
  id : Request_id.t;
  action : string;
      (** ["create"], ["restart"], ["switch_account"] or ["settings"] *)
  source : Source.t;
  preset : string option;
  name : string option;
  model : string option;
  effort : string option;
  conversation : string option;
  account : string option;
  from_account : string option;
  state : public_state;
  created_at : float;
  result : Yojson.Safe.t;  (** [`Null] while there is none *)
  lease_expires_at : float option;
      (** kept after the decision, as the Python column is (a quirk) *)
  switch_binding : Yojson.Safe.t option;
      (** internal; absent from {!public_to_yojson} *)
}

val public_to_yojson : view -> Yojson.Safe.t
(** [Requests.public]: no binding, no conversation; [effort] only for settings.
*)

val state_to_string : public_state -> string

val create :
  t ->
  now:Instant.t ->
  id:Request_id.t ->
  source:Source.t ->
  body:Yojson.Safe.t ->
  enabled_agents:string list ->
  resumable:string list ->
  ?current_account:Account.t ->
  ?conversation:string ->
  ?switch_binding:Yojson.Safe.t ->
  ?unique_active_switch:bool ->
  unit ->
  (t * view, error) result
(** Validates the body (unknown fields, action, name, model, effort, preset,
    switch and binding), prunes, applies the quotas and adds a [Pending] row. A
    body that is not an object, or repeats a key, is [Invalid_request_fields].
*)

val own : t -> now:Instant.t -> id:string -> source:Source.t -> t * view option

val pending : t -> now:Instant.t -> t * view list
(** [Pending] and [Claimed] rows, by creation time then id. *)

val status : t -> now:Instant.t -> id:string -> t * view option

type grant = {
  request : view;
  tab_nonce : Tab_nonce.t;
  claim_nonce : Lease_secret.t;
  lease_expires_at : float;
}

val claim :
  t ->
  now:Instant.t ->
  id:string ->
  tab_nonce:Tab_nonce.t ->
  ?claim_nonce:string ->
  fresh:Lease_secret.t ->
  unit ->
  t * grant option
(** A [Pending] row becomes [Claimed] under [fresh], expiring at
    [min (now + claim_ttl) (created + ttl)]. A [Claimed] row is renewed (same
    grant, same expiry: the lease is not extended) only with its own tab nonce
    and secret; a stale lease is not a decision and returned to the queue by
    pruning. [None] otherwise. [claim_nonce] given for a [Pending] row is
    [None]. *)

val existing_decision :
  t ->
  now:Instant.t ->
  id:string ->
  approve:bool ->
  claim_nonce:string ->
  t * view option

val decide :
  t ->
  now:Instant.t ->
  id:string ->
  approve:bool ->
  claim_nonce:string ->
  ?approved_options:string list ->
  ?options_revision:string ->
  unit ->
  t * view option
(** Only the holder of the current lease decides; repeating the same decision
    returns the stored row; approving a [Create] needs the launch-option
    snapshot ([approved_options] and [options_revision]); a rejection is
    terminal. The returned row is looked up after pruning, so a rejection that
    the terminal budget evicts at once answers [None] (kept from Python). *)

val approved : t -> now:Instant.t -> t * view list

val begin_execution :
  t -> now:Instant.t -> id:string -> t * (view * string list option) option
(** Approved rows only; the second component is the approved launch options of a
    [Create]. *)

val finish :
  t ->
  now:Instant.t ->
  id:string ->
  ?result:Yojson.Safe.t ->
  ?error:string ->
  ?detail:(string * Yojson.Safe.t) list ->
  unit ->
  t * view option
(** Executing rows only: [Completed] with [result] or, with [error], [Failed]
    with [{...detail, "error": error}]. No pruning before the transition (as in
    Python), pruning after. *)

val reopen : t -> now:Instant.t -> t
(** What opening the store does across a process lifetime: an in-flight
    execution becomes [Execution_unknown], never an automatic second invocation;
    then pruning. *)

val length : t -> int

(** {2 Tests} *)

val active_count : t -> int

val raw_states : t -> (string * string) list
(** [(id, state)] sorted by id, with the state names of the Python store
    ([approved_options_v1], [settings_executing], ...), for differential tests.
*)
