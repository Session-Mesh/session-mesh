(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type t

type watch
(** A watch, in the activation it was read in: each time the owner resumes a
    stopped watch, or approves it again, a new activation starts, and a handle
    of an earlier one is answered [Error Revoked]. *)

type approval
(** The grant identity and activation of a granted pair, read before its baseline. *)

type error = Invalid | Storage | Limit | Revoked
type occurrence = { key : string; text : string }
type display_title = { grant : string; title : string }
type activity = { closed : bool; fingerprint : string; now : float }
type delivery = { id : string; event : occurrence }

type subscription = {
  watch : watch;
  recipient : Mesh_mail_ids.Identity.t;
  binding : string;
  next_poll : float;
}

val open_store : string -> (t, error) result
val close : t -> unit
val id : watch -> string


(** {1 Owner decisions}

    One row per (incarnation, binding): a request waiting for the owner, or
    the owner's decision. A watch is active only for a [`Granted] row.
    [`Revoked] is a watch the owner stopped: its watch row is kept, inactive,
    and the owner may resume it. *)

type grant_state = [ `Pending | `Granted | `Refused | `Revoked ]

type grant = {
  grant_id : string;  (** 32 lowercase hex digits, random *)
  incarnation : Mesh_mail_ids.Identity.t;
  request : string;  (** the canonical binding *)
  state : grant_state;
  automatic : bool;  (** granted by the operator's auto-approve setting *)
  requested : float;  (** when the current request was made *)
  request_id : string;
      (** the current request, what the owner decides: the grant id for the
          first request of the pair, a new random id each time the agent asks
          again after a stop *)
  activation : int64;
}

type answer =
  | Awaiting_owner of grant  (** a pending request, created now or before *)
  | Allowed of grant  (** granted, by the owner or automatically *)
  | Refused
      (** a refusal, reported once, then cleared (a stopped watch stays stopped) *)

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
    answered [Refused] and deleted. A stopped row whose request the owner
    refused is answered [Refused] once and stays stopped. Any other
    stopped ([`Revoked]) row becomes a pending request again, which [auto]
    never grants: the owner stopped that watch. Otherwise [auto] grants an unknown or pending pair at once. A new
    pending request beyond {!max_pending_per_recipient} for the recipient or
    {!max_pending} in all is [Error Limit]; so is a new pending or granted row
    beyond {!max_grants_per_recipient} for the recipient or {!max_grants}
    in all, a stopped row asked again included. Nothing is evicted. *)

val default_binding : t -> recipient:Mesh_mail_ids.Identity.t -> url:string -> (string option, error) result
(** The account binding previously selected for a request without an explicit alias. *)

val request_default :
  t -> recipient:Mesh_mail_ids.Identity.t -> url:string -> binding:string ->
  auto:bool -> auto_pending:bool -> now:float -> (answer, error) result
(** Like [request], pin the selected account for future omitted-account
    requests. If another request has pinned a different binding meanwhile,
    return [Error Storage]; the caller must resolve and check it again. *)

val request_configured : t -> recipient:Mesh_mail_ids.Identity.t -> binding:string ->
  auto:bool -> now:float -> (answer, error) result
(** Apply the current per-account policy to a new pair. An already pending
    pair still requires its owner's decision. *)

val granted :
  t -> recipient:Mesh_mail_ids.Identity.t -> binding:string ->
  (grant option, error) result
(** The pair's row when it is granted. *)

val awaiting : t -> id:string -> (grant option, error) result
(** The pending request with this request id. *)

val decide : t -> id:string -> allow:bool -> now:float -> (grant option, error) result
(** For the pending request with this request id, compare-and-set from
    [`Pending] to [`Granted] or [`Refused] ([`Revoked]
    when the request was made again after a stop: the watch stays stopped,
    and {!request} reports the refusal once); [None] when
    the id is unknown or no longer pending. *)

val unregister :
  t -> recipient:Mesh_mail_ids.Identity.t -> url:string -> (grant list, error) result
(** Withdraw the recipient's granted watches for this canonical URL, across
    account bindings, atomically deleting their grants, watches and notices.
    Return the removed grants for connector cleanup. *)

val revoke_grant : t -> id:string -> now:float -> (grant option, error) result
(** Stop a watch: compare-and-set from [`Granted] to [`Revoked], making the
    grant's watch inactive in the same transaction; [None] when the id is
    unknown or not granted. *)

val resumable : t -> id:string -> (grant option, error) result
(** The stopped grant with this id while its inactive watch row is kept,
    unless the watch stopped because its event history is full: a resume
    would reach the same limit at once. *)

val resume_grant : t -> id:string -> now:float -> (grant option, error) result
(** Compare-and-set from [`Revoked] to [`Granted] (a manual grant) for a
    {!resumable} id; [None] otherwise. [Error Limit] beyond
    {!max_grants_per_recipient} or {!max_grants}. The watch stays inactive
    until {!register} stores a fresh baseline. *)

val requests : t -> (grant list, error) result
(** The pending requests, oldest first. *)

val grants : t -> (grant list, error) result
(** The granted rows, oldest first. *)

val bindings : t -> (string list, error) result
(** All retained identities, including pending and stopped watches. *)

val revoke_ungranted : t -> (unit, error) result
(** Revoke every active watch without a granted row (boot reconciliation). *)

val purge_absent :
  t -> present:(Mesh_mail_ids.Identity.t -> bool) -> (grant list, error) result
(** Delete the rows of incarnations [present] rejects and revoke their
    watches and notice consent. Return all deleted grants for cleanup. Call it only with a
    successful session list. *)

val transfer_incarnation :
  t -> old_:Mesh_mail_ids.Identity.t -> new_:Mesh_mail_ids.Identity.t ->
  (unit, error) result
(** After a verified session restoration, move the old incarnation's grants
    and watches to the restored incarnation in one transaction. Preserve row
    identities, history, notice receipts and deadlines, and advance activations
    to invalidate old handles. A repeated transfer is harmless. Reject a change
    of agent or a conflicting destination grant ([Error Invalid]) and any
    destination beyond the grant limits ([Error Limit]). *)

val has_recipient : t -> Mesh_mail_ids.Identity.t -> (bool, error) result
(** Whether an incarnation has retained watch decisions or notices that a
    verified restore needs to carry. *)

val find :
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  binding:string ->
  ([ `Watching of watch | `Approved of approval ], error) result
(** [`Watching watch] for the existing active watch of the pair's granted
    row, [`Approved approval] for a granted pair without an active watch yet
    (a resumed watch included), to pass to {!register} with the baseline read
    after this call, and [Error Revoked] when the pair is not granted. *)

val due : t -> watch -> now:float -> (bool, error) result
(** Whether the next forge read is due at Unix time [now]. Rows migrated from
    a previous version and watches without activity data are due immediately. *)

val register :
  ?activity:activity ->
  ?display_title:display_title ->
  ?approval:approval ->
  ?signals:Mesh_forge_signals.t ->
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  binding:string ->
  baseline:occurrence list ->
  (watch, error) result
(** [binding] identifies the authorized connector and exact upstream resource.
    Repeat registration for the same recipient and binding preserves the first
    baseline. The inactive watch of a resumed grant is reactivated with
    [baseline], so events of the pause are never delivered. The pair must be
    granted when the transaction runs, else [Error Revoked]: a decision or stop
    racing the baseline read can never leave an active watch behind a refused
    or stopped pair. With [approval], the pair must still be in that
    activation, else [Error Revoked]: a baseline read before the owner stopped
    and resumed the watch never reactivates it. A new watch removes the
    oldest eligible stopped rows with their events and notices, keeping at most
    128 rows. A resumed watch waiting for a baseline and a watch with readable
    unread notices from a limit stop are retained. When no row can be evicted,
    the registration returns [Error Limit].

    A [baseline] that would take the watch's history past
    {!max_event_count} events stops the watch in the same transaction, as
    {!stop_at_limit} does: nothing of it is recorded, the watch row is kept
    inactive (created for a first watch), the grant is stopped, the agent's
    notice is recorded, and the answer is [Error Limit]. *)

val max_event_count : int64
(** The event history cap of one watch. *)

val observe :
  ?activity:activity -> ?display_title:display_title -> ?signals:Mesh_forge_signals.t ->
  t -> watch -> occurrence list -> (unit, error) result
(** Record a complete poll atomically, only into the activation of [watch].
    Duplicate event keys retain their original delivery state. Events that
    would take the history past {!max_event_count} record nothing and answer
    [Error Limit]. The same transaction records already pending or claimed
    deliveries in the local inbox and stops the watch with its limit notice. *)

val stop_at_limit : t -> watch -> (unit, error) result
(** Stop [watch], active in its activation (else [Error Revoked]), because its
    event history is full. Earlier pending and claimed deliveries go into the
    local inbox. The watch becomes inactive and marked so, its grant [`Revoked]
    (stopped, as by the owner, so that a new request of the
    agent waits for the owner and the watch is not {!resumable}), and one
    notice for the agent, "Forge watch stopped: event history limit reached
    for <binding>", is recorded. The notices of such a watch, this one and
    those accepted before the stop, stay readable ({!limit_notices},
    {!acknowledge_notice}) and may wake the agent ({!limit_subscriptions},
    {!claim_notice_wake}) until acknowledged. *)

val limit_notice_text : string -> string
(** The text of the agent's notice for a binding stopped at the limit. *)

type display = {
  url : string;  (** the binding *)
  grant_ref : string;  (** the grant id, what the owner stops or resumes *)
  auto : bool;  (** an active watch whose grant was automatic *)
  stopped : bool;  (** stopped by the owner or at the event limit *)
  restart_pending : bool;  (** A later approval request after a refusal to restart. *)
  watching : bool;
      (** granted and its watch active; [false] for a granted row whose baseline
          read is running or failed (not watching yet), and for a stopped row *)
  limit_reached : bool;
      (** stopped because its event history is full: not resumable *)
  cached : display_title option;
}

val displays :
  t -> recipient:Mesh_mail_ids.Identity.t -> (display list, error) result
(** Granted rows, their watch active or still waiting for a baseline read,
    and kept stopped watches, for this exact recipient, with their stored
    title when there is one. *)

val displays_current :
  t -> recipient:Mesh_mail_ids.Identity.t -> display list -> bool
(** Recheck prepared rows without waiting for another transaction. *)

val subscriptions : t -> (subscription list, error) result

val limit_subscriptions : t -> (subscription list, error) result
(** The watches stopped at the event limit that still have an unacknowledged
    notice: what a wake may still be reserved for. *)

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
(** Stop a watch only in the handle's activation. *)

val accept_notice : t -> watch -> delivery -> (bool, error) result
(** Atomically accept a claimed delivery and create the host notice. Replays of
    the same accepted delivery succeed without creating a second notice. *)

val decide_notices : t -> watch -> allow:bool -> (unit, error) result
(** Owner-only decision for this subscription. A denial hides its notices. *)

val notices :
  t -> recipient:Mesh_mail_ids.Identity.t -> (delivery list, error) result
(** {!notices_with_binding} for the recipient's active watches, then
    {!limit_notices}. *)

val notices_with_binding :
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  bindings:string list ->
  ((string * delivery) list, error) result
(** Unacknowledged notices of the recipient's active, consented watches of
    [bindings]. *)

val limit_notices_with_binding :
  t -> recipient:Mesh_mail_ids.Identity.t -> ((string * delivery) list, error) result

val limit_notices :
  t -> recipient:Mesh_mail_ids.Identity.t -> (delivery list, error) result
(** Unacknowledged notices of the recipient's watches stopped at the event
    limit (see {!stop_at_limit}), whatever their grant: the stop notice and
    those accepted before it. *)

val acknowledge_notice :
  ?bindings:string list ->
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  id:string ->
  (bool, error) result
(** Acknowledgement hides the notice while retaining its durable receipt.
    [bindings] restricts the active watches; a notice of a watch stopped at
    the event limit is acknowledged whatever [bindings]. *)

val wake_claim_lease_seconds : float
(** Maximum time a durable wake reservation remains unavailable after a
    worker exits before resolving it. *)

val claim_notice_wake :
  t -> watch -> now:float -> ((string * string list * string) option, error) result
(** Durably reserve a batch of approved, unread notices before attempting a
    wake. A reservation expires after {!wake_claim_lease_seconds}; the returned
    token fences a late refusal from releasing a newer reservation. [watch]
    is active in its activation or stopped at the event limit, else
    [Error Revoked]. *)

val defer_notice_wake :
  t -> watch -> token:string -> string list -> (unit, error) result
(** Release a reservation only when the transport proves it did not send. *)
