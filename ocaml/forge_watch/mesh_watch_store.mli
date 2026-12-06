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

val find :
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  binding:string ->
  (watch option, error) result
(** [Some watch] for the existing active watch, [None] for a new binding, and
    [Error Revoked] if this watch was revoked. *)

val register :
  ?display_title:display_title ->
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  binding:string ->
  baseline:occurrence list ->
  (watch, error) result
(** [binding] identifies the authorized connector and exact upstream resource.
    Repeat registration for the same recipient and binding preserves the first
    baseline. *)

val observe : ?display_title:display_title -> t -> watch -> occurrence list -> (unit, error) result
(** Record a complete poll atomically. Duplicate event keys retain their
    original delivery state. *)

val active_displays :
  t -> recipient:Mesh_mail_ids.Identity.t -> ((string * display_title option) list, error) result
(** Active bindings for this exact recipient, including watches created before title storage. *)

val displays_current :
  t -> recipient:Mesh_mail_ids.Identity.t -> (string * display_title option) list -> bool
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
