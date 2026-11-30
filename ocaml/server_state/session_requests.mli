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
    [ValueError] or [IntegrityError] rolls back the pruning done at its start:
    a known quirk), and the validation errors raised before any transaction
    ({!claim}).

    Invariants made unrepresentable by the types (in the implementation):
    - a row's action is a GADT indexed by what its approval carries, and the
      row's state is indexed the same way: an approved or executing [Create]
      always holds its launch-option snapshot, and no other action can hold
      one; the stored state names ([approved_options_v1], [settings_*],
      [native_*]) are derived from the action, not stored beside it;
    - a claimed row carries its lease (tab nonce, secret, expiry);
    - ids, lease secrets, tab nonces and accounts are abstract, built only by
      validating constructors; an operation takes a {!Request_id.key} or a
      {!Lease_secret.key}, never a raw string.

    Only runtime-checked: the quotas ([max_active] non-terminal rows,
    [max_active_per_source] per source, in {!create}); the terminal budget
    ([max_terminal] among rows the retention predicate does not protect, in
    every pruning); the uniqueness of ids ({!Duplicate_id}); lease expiry and
    the time comparisons. *)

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

  type key
  (** The id a caller asks for, as it arrived (a query parameter, a path).
      Python looks any string up; every stored id is a token, so a string
      that is not one matches no row, but the call still prunes (the pruning
      time is observable). A [key] keeps that behaviour without passing raw
      strings to the operations. *)

  val key : string -> key
end

module Lease_secret : sig
  type t

  val of_token : string -> t option
  (** 32 characters of the URL-safe alphabet ([token_urlsafe(24)]). *)

  val to_string : t -> string

  type key
  (** A lease secret presented by a browser, as it arrived. A string that is
      not a token never matches a lease or a decision. *)

  val key : string -> key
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
      (kept for the quota rule).

      Python compares sources in two ways, and so does the port: the
      per-source quota compares the stored JSON text (SQL [source_json = ?]:
      NaN matches NaN, [2] differs from [2.0], [-0.0] from [0.0]); {!own} and
      the pending-switch rule use Python [==] on the decoded values ([2]
      equals [2.0] and [True] equals [1]; NaN equals nothing). *)

  val of_yojson : Yojson.Safe.t -> t option
  (** [None] unless an object with a string [id], a number [created] and a
      string [agent]. Stricter than Python, which takes the dict the server
      built: a [created] integer of 2{^62} or more in magnitude is refused, as
      is a duplicated top-level key. A key repeated inside a nested object
      keeps its last value, as in the dict [json.loads] builds. *)
  val agent : t -> string

  val to_yojson : t -> Yojson.Safe.t
  (** Keys sorted and unique, as stored. *)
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
    Checks in Python's order: pending switch, global quota, per-source quota,
    then the id ([Duplicate_id], which keeps the stored row; the caller draws
    a fresh id).

    Stricter than Python: a binding [agent_pid] of 2{^62} or more is
    [Invalid_switch_binding] (Python accepts any positive integer). *)

val own :
  t -> now:Instant.t -> id:Request_id.key -> source:Source.t -> t * view option
(** The row, if its source equals [source] under Python [==] (see {!Source}). *)

val pending : t -> now:Instant.t -> t * view list
(** [Pending] and [Claimed] rows, by creation time then id. *)

val status : t -> now:Instant.t -> id:Request_id.key -> t * view option

type grant = {
  request : view;
  tab_nonce : Tab_nonce.t;
  claim_nonce : Lease_secret.t;
  lease_expires_at : float;
}

val claim :
  t ->
  now:Instant.t ->
  id:Request_id.key ->
  tab_nonce:Tab_nonce.t ->
  ?claim_nonce:Lease_secret.key ->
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
  id:Request_id.key ->
  approve:bool ->
  claim_nonce:Lease_secret.key ->
  t * view option

val decide :
  t ->
  now:Instant.t ->
  id:Request_id.key ->
  approve:bool ->
  claim_nonce:Lease_secret.key ->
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
  t ->
  now:Instant.t ->
  id:Request_id.key ->
  t * (view * string list option) option
(** Approved rows only; the second component is the approved launch options of a
    [Create]. *)

val finish :
  t ->
  now:Instant.t ->
  id:Request_id.key ->
  ?result:Yojson.Safe.t ->
  ?error:string ->
  ?detail:(string * Yojson.Safe.t) list ->
  unit ->
  t * view option
(** Executing rows only: [Completed] with [result] or, with [error], [Failed]
    with [{...detail, "error": error}] (one entry per key: a key repeated in
    [detail] keeps its last value, and [error] replaces any in [detail]). No
    pruning before the transition (as in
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
