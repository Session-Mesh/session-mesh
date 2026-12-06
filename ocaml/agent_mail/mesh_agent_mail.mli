(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Bounded private inboxes between live agent incarnations ([agentmail.py]).

    {b Owner of the state.} The file [agent-mail.json] (version 4, next to its
    [.lock]) has exactly one writer at a time. Before the G4 cutover that writer
    is the Python web server; at the cutover the OCaml front server becomes the
    only one (it owns the process-wide {!t} below, and the Python module is
    deleted in the same change). Both implementations use the same file and the
    same BSD [flock(2)] on [agent-mail.json.lock], so a rollback is switching
    the route group back to the Python server; the two still must not both write
    at once (the in-process pruning hold and the wake claim are not shared).

    {b Authority.} Three modules, three callers, none of which can reach the
    operations of another:
    - {!Agent}: what an agent session may do, as the incarnation it proves to be
      live. Message text is returned only by {!Agent.read}, after an owner
      decision.
    - {!Owner}: the browser owner's decisions and views.
    - {!Dispatch}: the wake dispatcher's claim and completion.
    - {!Maintenance}: pruning hold, incarnation transfer, legacy recovery.

    Each operation takes the live incarnations of the moment ([~live]): an
    incarnation that is not in it is {!Not_live}, whatever the file says.

    {b Behaviour.} Every operation mirrors the Python function of the same name,
    including the order of its checks; the vectors in [test/vectors] are run
    through both. An invalid or inconsistent file is set aside as
    [agent-mail.json.corrupt-<ns>] and an empty mailbox replaces it, exactly as
    Python does. *)

open Mesh_mail_ids

val max_messages : int
val max_inbox : int
val max_owner_mailbox : int
val max_wake_batches : int
val max_consent_requests : int
val max_always_policies : int

(** What an operation can refuse; mirrors the [MailError] classes. *)
type error =
  | Invalid_request of string
  | Not_live
  | Not_found
  | Full
  | Storage of string
  | Consent_pending of consent_request
  | Not_claimed  (** [MailError("Notification not claimed")]. *)

and consent_state = Pending | Granted

and consent_request = {
  id : Hex32.t;
  message_id : Hex32.t;
  source : Identity.t;
  target : Identity.t;
  created : Stamp.t;
  state : consent_state;
}

val error_message : error -> string

type policy = {
  id : Hex32.t;
  source : Identity.t;
  target : Identity.t;
  created : Stamp.t;
}

type wake_state = Wake_pending | Wake_claimed | Wake_injected

type wake = private {
  notification_id : Hex32.t;
  target : Identity.t;
  state : wake_state;
  seqs : int list;
      (** Sorted, distinct; empty only for a completed wake whose members are
          gone. *)
  from_seq : int;
  through_seq : int;
  count : int;
}

type message = {
  id : Hex32.t;
  conversation_id : Hex32.t;
  source : Identity.t;
  target : Identity.t;
  kind : kind;
  text : Text.t;
  created : Stamp.t;
  seq : int;
}
(** A stored message. *)

type message_view = {
  id : Hex32.t;
  conversation_id : Hex32.t;
  source : Identity.t;
  kind : kind;
  text : Text.t;
  created : Stamp.t;
  seq : int;
}

type receipt = {
  id : Hex32.t;
  conversation_id : Hex32.t;
  target : Identity.t;
  kind : kind;
  created : Stamp.t;
  seq : int;
}

type authorization = Always | Once | Awaiting_owner | Undecided

type inbox_entry = {
  id : Hex32.t;
  conversation_id : Hex32.t;
  source : Identity.t;
  kind : kind;
  created : Stamp.t;
  seq : int;
  authorization : authorization;
}

type env = {
  file : string;  (** [agent-mail.json]; its directory is created 0700. *)
  now : unit -> float;
  token : unit -> Hex32.t;  (** A fresh random identifier (16 random bytes). *)
  offers : unit -> Identity.t list option;
      (** [respawn.mail_offers]: the incarnations a restore may still bring
          back, [None] when unknown (nothing is then pruned). *)
}

val default_token : unit -> Hex32.t
(** 16 bytes of [/dev/urandom]. *)

type t
(** A mailbox: its file, a mutex and the pruning hold. One per process. *)

val create : env -> t

(** A live listing: the valid incarnations, keyed by name (the last one wins).
*)
module Live : sig
  type t

  val make : listed_at:float -> Identity.t list -> t
  (** [listed_at]: a time taken before the listing was read. Pruning keeps an
      absent incarnation created at or after it, which the listing could not
      show. *)

  val of_json_list : listed_at:float -> Yojson.Safe.t list -> t
  (** Entries that are not exactly [{id, created, agent}] are dropped. *)

  val identities : t -> Identity.t list
  val listed_at : t -> float
end

module Agent : sig
  val peers :
    t -> source:Identity.t -> live:Live.t -> (Identity.t list, error) result

  val inbox :
    t -> target:Identity.t -> live:Live.t -> (inbox_entry list, error) result
  (** Metadata only. *)

  val read :
    t ->
    target:Identity.t ->
    message_id:string ->
    live:Live.t ->
    ?now:float ->
    unit ->
    (message_view, error) result
  (** The text, only under an owner decision; [Consent_pending] otherwise (and
      the request is created at the first read). A [once] grant is consumed. *)

  val send :
    t ->
    source:Identity.t ->
    target:Identity.t ->
    kind:string ->
    text:string ->
    live:Live.t ->
    ?now:float ->
    unit ->
    (receipt, error) result

  val reply :
    t ->
    target:Identity.t ->
    reply_to:string ->
    kind:string ->
    text:string ->
    live:Live.t ->
    ?now:float ->
    unit ->
    (receipt, error) result

  val acknowledge :
    t ->
    target:Identity.t ->
    ids:string list ->
    live:Live.t ->
    (string list, error) result
end

module Owner : sig
  type decision = No | Yes | Always_trust

  val decision_of_string : string -> decision option

  type decided = {
    request : consent_request;
    decision : decision;
    policy : policy option;
  }

  type projection = { requests : consent_request list; always : policy list }

  val consent_projection : t -> (projection, error) result
  (** Pending requests and standing policies, never message text. *)

  type overview = {
    identity : Identity.t;
    inbox_count : int;
    outbox_count : int;
    always : policy list;
  }

  val overview : t -> live:Live.t -> (overview list, error) result

  type mailbox = {
    identity : Identity.t;
    received : message list;
    sent : message list;
    truncated : bool;
    requests : consent_request list;
    always : policy list;
  }

  val mailbox :
    t -> identity:Identity.t -> live:Live.t -> (mailbox, error) result
  (** Read-only: never prunes, saves, consumes a grant or creates a request. *)

  val decide :
    t ->
    request_id:string ->
    decision:string ->
    ?now:float ->
    unit ->
    (decided, error) result

  val revoke : t -> policy_id:string -> (policy, error) result
end

module Dispatch : sig
  val claim_wake :
    t -> target:Identity.t -> live:Live.t -> (wake option, error) result
  (** The oldest uninjected notification, claimed durably; a retry returns the
      same one. *)

  val mark_injected :
    t ->
    target:Identity.t ->
    notification_id:string ->
    live:Live.t ->
    (wake, error) result
  (** Idempotent; [Not_claimed] for a wake that was never claimed. *)
end

module Maintenance : sig
  val hold_pruning : t -> unit
  val release_pruning : t -> unit

  val transfer_incarnation :
    t -> old_:Identity.t -> new_:Identity.t -> (bool, error) result
  (** Everything addressed to or sent by [old_] now names [new_]; the agent kind
      must match ([Invalid_request]). [true] when something moved. *)

  val recover_legacy_wakes :
    t ->
    notification_ids:string list ->
    expected_digest:string ->
    acknowledge_manual_handling:bool ->
    (int * int, error) result
  (** [(completed, messages)]: the operator primitive for a v2/v3 file. *)
end

(** JSON of the results, as the Python functions return them. *)
module Json : sig
  val consent_request : consent_request -> Yojson.Safe.t
  val policy : policy -> Yojson.Safe.t
  val wake : wake -> Yojson.Safe.t
  val receipt : receipt -> Yojson.Safe.t
  val message_view : message_view -> Yojson.Safe.t
  val message : message -> Yojson.Safe.t
  val inbox_entry : inbox_entry -> Yojson.Safe.t
  val decided : Owner.decided -> Yojson.Safe.t
  val projection : Owner.projection -> Yojson.Safe.t
  val overview : Owner.overview -> Yojson.Safe.t
  val mailbox : Owner.mailbox -> Yojson.Safe.t
end
