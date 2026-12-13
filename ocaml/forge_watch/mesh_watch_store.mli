(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type t
type watch
type error = Invalid | Storage | Limit | Revoked
type occurrence = { key : string; text : string }
type display_title = { grant : string; title : string }
type delivery = { id : string; event : occurrence }

type subscription = {
  watch : watch;
  recipient : Mesh_mail_ids.Identity.t;
  binding : string;
}

val open_store : string -> (t, error) result
val close : t -> unit
val id : watch -> string


(** {1 Owner decisions}

    One row per (incarnation, binding): a request waiting for the owner, or
    the owner's decision. A watch exists only for a [`Granted] row. *)

type grant_state = [ `Pending | `Granted | `Refused | `Revoked ]

type grant = {
  grant_id : string;  (** 32 lowercase hex digits, random *)
  incarnation : Mesh_mail_ids.Identity.t;
  request : string;  (** the canonical binding *)
  state : grant_state;
  automatic : bool;  (** granted by the operator's auto-approve setting *)
  requested : float;
}

type answer =
  | Awaiting_owner of grant  (** a pending request, created now or before *)
  | Allowed of grant  (** granted, by the owner or automatically *)
  | Refused  (** a refusal (reported once, then cleared) or a revocation *)

val max_pending_per_recipient : int64
val max_pending : int64
val max_grants_per_recipient : int64
val max_grants : int64

val request :
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  binding:string ->
  auto:bool ->
  now:float ->
  (answer, error) result
(** The agent's request for a pair, in one transaction. A refused row is
    answered [Refused] and deleted; a revoked row stays [Refused] whatever
    [auto]. Otherwise [auto] grants an unknown or pending pair at once. A new
    pending request beyond {!max_pending_per_recipient} for the recipient or
    {!max_pending} in all is [Error Limit]; so is a new pending or granted row
    beyond {!max_grants_per_recipient} for the recipient or {!max_grants}
    in all. Nothing is evicted. *)

val granted :
  t -> recipient:Mesh_mail_ids.Identity.t -> binding:string ->
  (grant option, error) result
(** The pair's row when it is granted. *)

val awaiting : t -> id:string -> (grant option, error) result
(** The pending request with this id. *)

val decide : t -> id:string -> allow:bool -> now:float -> (grant option, error) result
(** Compare-and-set from [`Pending] to [`Granted] or [`Refused]; [None] when
    the id is unknown or no longer pending. *)

val revoke_grant : t -> id:string -> now:float -> (grant option, error) result
(** Compare-and-set from [`Granted] to [`Revoked], revoking the grant's watch
    in the same transaction; [None] when the id is unknown or not granted. *)

val requests : t -> (grant list, error) result
(** The pending requests, oldest first. *)

val grants : t -> (grant list, error) result
(** The granted rows, oldest first. *)

val revoke_ungranted : t -> (unit, error) result
(** Revoke every active watch without a granted row (boot reconciliation). *)

val purge_absent :
  t -> present:(Mesh_mail_ids.Identity.t -> bool) -> (grant list, error) result
(** Delete the rows of incarnations [present] rejects and revoke their active
    watches; the deleted granted rows are returned. Call it only with a
    successful session list. *)

val find :
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  binding:string ->
  (watch option, error) result
(** [Some watch] for the existing active watch of the pair's granted row,
    [None] for a granted pair without a watch yet, and [Error Revoked] when the
    pair is not granted or its watch was revoked. *)

val register :
  ?display_title:display_title ->
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  binding:string ->
  baseline:occurrence list ->
  (watch, error) result
(** [binding] identifies the authorized connector and exact upstream resource.
    Repeat registration for the same recipient and binding preserves the first
    baseline. The pair must be granted when the transaction runs, else
    [Error Revoked]: a decision or revocation racing the baseline read can
    never leave a watch behind a refused or revoked pair. At most 128 active
    watches ([Error Limit]); a new watch removes the oldest revoked ones, with
    their events and notices, so that the table never holds more than 128. *)

val observe : ?display_title:display_title -> t -> watch -> occurrence list -> (unit, error) result
(** Record a complete poll atomically. Duplicate event keys retain their
    original delivery state. *)

type display = {
  url : string;  (** the binding *)
  grant_ref : string;  (** the grant id, what the owner revokes *)
  auto : bool;  (** the grant was automatic *)
  cached : display_title option;
}

val active_displays :
  t -> recipient:Mesh_mail_ids.Identity.t -> (display list, error) result
(** Active watches of granted rows for this exact recipient, with their stored
    title when there is one. *)

val displays_current :
  t -> recipient:Mesh_mail_ids.Identity.t -> display list -> bool
(** Recheck prepared rows without waiting for another transaction. *)

val subscriptions : t -> (subscription list, error) result

val pending : t -> watch -> (delivery list, error) result
(** A bounded batch ready for delivery. *)

val claimed : t -> watch -> (delivery list, error) result
(** A bounded batch of claimed deliveries available for receipt reconciliation.
*)

val claim : t -> watch -> delivery -> (bool, error) result
(** Only one dispatch worker can claim a pending delivery. A claim survives
    crash and is not automatically sent again. *)

val resolve :
  t ->
  watch ->
  delivery ->
  [ `Accepted | `Not_delivered ] ->
  (bool, error) result
(** Resolve an existing claim. [`Not_delivered] requires definitive absence of
    delivery, so an uncertain write stays claimed. *)

val revoke : t -> watch -> (unit, error) result

val accept_notice : t -> watch -> delivery -> (bool, error) result
(** Atomically accept a claimed delivery and create the host notice. Replays of
    the same accepted delivery succeed without creating a second notice. *)

val decide_notices : t -> watch -> allow:bool -> (unit, error) result
(** Owner-only decision for this subscription. A denial hides its notices. *)

val notices :
  t -> recipient:Mesh_mail_ids.Identity.t -> (delivery list, error) result

val notices_with_binding :
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  bindings:string list ->
  ((string * delivery) list, error) result

val acknowledge_notice :
  ?bindings:string list ->
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  id:string ->
  (bool, error) result
(** Acknowledgement hides the notice while retaining its durable receipt. *)

val wake_claim_lease_seconds : float
(** Maximum time a durable wake reservation remains unavailable after a
    worker exits before resolving it. *)

val claim_notice_wake :
  t -> watch -> now:float -> ((string * string list * string) option, error) result
(** Durably reserve a batch of approved, unread notices before attempting a
    wake. A reservation expires after {!wake_claim_lease_seconds}; the returned
    token fences a late refusal from releasing a newer reservation. *)

val defer_notice_wake :
  t -> watch -> token:string -> string list -> (unit, error) result
(** Release a reservation only when the transport proves it did not send. *)
