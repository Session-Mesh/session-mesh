(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The snapshot of the mesh sessions ([respawn.py]), so that they can be
    offered back after a PTY-host restart, and the restore rules built on it.

    {v
    {"version": 1, "host": null | "<pid>:<start ticks>", "live": [entry], "lost": [entry]}
    v}

    Every read validates: an {!entry} exists only through {!valid_entry}
    (directly, or through {!entry_of} and {!load}), so the name, the
    conversation id and the argument vector a restore uses have their checked
    form. Whether the directory still exists is the caller's [usable] check,
    asked again whenever an offer is shown or restored.

    The identity registry ([session-identities.json]) is {!Mesh_identity};
    this module holds the respawn-side rules around it: which conversation a
    restore resumes ({!resolved_identity}), the claims a listing makes, the
    first-run migration, the launch claim ({!claim_change}) and the update
    rules of the file ({!Registry_update}). *)

type json = Yojson.Safe.t

val max_entries : int
val keep_seconds : float
val mail_retention_seconds : float

(** {1 Checked values} *)

module Name : sig
  type t = private string
  (** [[A-Za-z0-9_-]{1,48}]. *)

  val of_string : string -> t option
end

module Sid : sig
  type t = private string
  (** [[0-9A-Za-z][0-9A-Za-z_-]{7,63}]: never an option, it ends up in argv. *)

  val of_string : string -> t option
end

module Nonce : sig
  type t = private string
  (** 32 lower-case hex digits ([sessiontoken.new_nonce]). *)

  val of_string : string -> t option
end

module Account : sig
  type t = private string
  (** An operator's alias id, [[a-z0-9-]{1,32}]. *)

  val of_string : string -> t option
end

module Revision : sig
  type t = private string
  (** 64 lower-case hex digits. *)

  val of_string : string -> t option
end

module Host : sig
  type t = private string
  (** The PTY host's identity, [[0-9]{1,10}:[0-9]{1,20}]. *)

  val of_json : json -> t option
end

type agent_kind = Claude | Codex | Pi | Opencode | Gemini | Agy | Copilot | Vibe

val agent_kind_name : agent_kind -> string
val agent_kinds : agent_kind list

(** Where a stored conversation id was read. [Null_source] is what Python
    writes when it carries the source of an entry that had none (an explicit
    [null] the next read drops). *)
type identity_source = Unset | Null_source | Hooks | Argv

type agent = private {
  kind : agent_kind;
  session_id : Sid.t option;
  argv : string list;  (** At most 200 arguments of at most 4096 code points. *)
  identity_source : identity_source;
  started : json option;  (** A finite number above zero. *)
}

type org = private {
  label : string option;  (** Cleaned, non-empty. *)
  folder : string option;
  rank : json option;  (** A non-negative integer. *)
}

type marker = private { nonce : Nonce.t; marker_created : json option;
  ordinary_resumed : bool option; ordinary_reason : string option; artifacts_empty_confirmed : bool option;
  ordinary_prepared : bool option; ordinary_org_state : string option; target_name : Name.t option }

type entry = private {
  name : Name.t;
  cwd : string;  (** Absolute, without NUL. *)
  created : json;  (** A finite number. *)
  agent : agent option;
  cmd : string option;
  lost_at : json option;
  org : org;
  account : Account.t option;
  account_context_revision : Revision.t option;  (** Only with [account]. *)
  default_context_revision : Revision.t option;  (** Never with an account. *)
  restoring : marker option;
  first_interaction_nonce : string option;
}

type state = private { host : Host.t option; live : entry list; lost : entry list }

val empty : state
val readable_source : [ `Missing | `Unreadable | `Text of string ] -> bool
val valid_intent_row : json -> bool
val valid_org : json -> org
val valid_entry : json -> entry option
val entry_to_json : entry -> json

val entry_of : json -> entry option
(** The entry of one session as [list_sessions] describes it. A conversation
    the history index guessed from the folder is never stored. *)

val load : [ `Missing | `Unreadable | `Text of string ] -> state
(** Lenient: what cannot be read is an empty snapshot; each entry is checked. *)

val state_to_json : state -> json
val state_equal : state -> state -> bool

(** {1 Recording a listing} *)

val record :
  state -> mesh:json list -> ?seen:(json * json) list -> now:float -> host:json -> unit -> state
(** The snapshot after a successful listing ([_keep_hooked_conversation] then
    [_advance]). [seen]: the (name, created) of every session the host
    listed, by default those of [mesh]. A restart is told by the host's
    identity changing; when one side is unknown, by no previously seen
    session remaining. *)

(** {1 Offers} *)

type usable = entry -> bool
(** Whether the entry's directory exists now. *)

val resolved_identity : Mesh_identity.registry -> entry -> entry * [ `Contested | `Unknown ] option
(** The conversation a restore of this lost entry resumes: the registry's
    first (a contested incarnation resumes nothing), else the snapshot's. An
    offer bound to an account context never resumes another conversation
    than the snapshot's. *)

val public : usable:usable -> Mesh_identity.registry -> entry list -> json list
(** What the page is told about offers: never the argument vector. *)

val provisional : state -> ((string * json) * json) list
val management_lost : state -> now:float -> json list
val lost_entry : usable:usable -> state -> string -> entry option
val mail_retention_ended : entry -> now:float -> bool
val by_rank : state -> string list -> string list

val mail_offers : [ `Missing | `Unreadable | `Text of string ] -> now:float -> json list option
(** The incarnations whose mail must not be pruned yet; [None] when the file
    cannot be read (the caller then keeps all). *)

val watch_offers : ?intents:[ `Missing | `Unreadable | `Text of string ] -> [ `Missing | `Unreadable | `Text of string ] -> now:float -> json list option
(** Forge watches are retained for the full lifetime of a recovery offer. *)

val drop_lost : state -> string list -> required:bool -> (state, [ `No_such_offer ]) result
val forget_live : state -> string -> json option -> state

val rename_folder : state -> old_name:string -> new_name:string -> state option
(** [None]: nothing to migrate (empty or equal cleaned names). *)

(** {1 The exact-restore precondition} *)

type expected_kind = Agent of agent_kind | Shell

type expected = private {
  e_name : Name.t;
  e_created : json;
  agent_kind : expected_kind;
  resume_id : Sid.t option;  (** Never for a shell. *)
  e_cwd : string;
}

type expected_error =
  | Not_closed
  | Bad_name
  | Bad_created
  | Bad_kind
  | Bad_resume_id
  | Shell_resume_id
  | Bad_cwd

val expected_error_message : expected_error -> string
val parse_expected : json -> (expected, expected_error) result
val expected_to_json : expected -> json

val offer_mismatch : entry -> expected -> string list
(** The keys that differ, in [name, created, agent_kind, resume_id, cwd]
    order. *)

val legacy_rebind_offers : usable:usable -> Mesh_identity.registry -> state -> json list
(** The offers a legacy bind can name: the expected conversation is the
    resolved one ({!resolved_identity}); an entry whose conversation is
    contested or unknown is not offered. *)

val rebind_offer :
  usable:usable ->
  Mesh_identity.registry ->
  state ->
  expected ->
  original:entry ->
  Account.t ->
  Revision.t ->
  (state, [ `Offer_changed ]) result

(** {1 The restore intent}

    An offer goes from unmarked to an intent (the nonce its session will
    carry, written durably before the session is created) to bound (the
    session's birth date added); an intent is withdrawn when no session was
    created. The phases are types: a birth date can only be bound to an
    intent, and only an intent can be withdrawn. Python's [_set_marker]
    checks none of this; the file still accepts any marker. *)
module Restore : sig
  type unmarked
  type intent
  type bound
  type 'phase offer

  type classified = Unmarked of unmarked offer | Intent of intent offer | Bound of bound offer

  val classify : entry -> classified
  val entry : _ offer -> entry
  val intent_nonce : intent offer -> Nonce.t
  val bound_nonce : bound offer -> Nonce.t

  (* [classify] reads the marker's shape for recovery: an [intent offer]
     from it says a marker is in the snapshot, not that this caller wrote it.
     The value that lets a caller create the session is the one
     {!Make.begin_restoring} returns, after its required write; as respawn.py's
     [_store], no write is made when the file already holds that exact
     marker, so a retry after a failed write whose rename landed returns the
     intent without a directory sync (the caller withdraws the intent after a
     failed begin, as the server does). The transitions are
     {!Make.begin_restoring}, {!Make.bind_restoring} and
     {!Make.withdraw_restoring}. As in respawn.py's [_set_marker], each
     replaces the marker of the offer's (name, created) without comparing it
     with the handle's: the caller serialises restores (the server's
     restore lock). *)

  val session_of : json list -> [ `Intent of intent offer | `Bound of bound offer ] -> json option
  (** The listed session the marker designates: same name, the marker's
      nonce in its host meta, and once bound the same birth date. *)
end

(** {1 Identity registry, respawn side} *)

val formats : Mesh_identity.formats
(** [CONVERSATION_RE]. *)

val listing_claims : json list -> nonces:((json * json) * string) list -> Mesh_identity.Claim.t list
(** The conversations a listing observed exactly (an open rollout, a pid
    file), as [observed] claims; invalid ones are left out. *)

val migrated_identities : state -> now:float -> Mesh_identity.registry
(** What a first run starts from: the snapshot's conversations a hook
    reported, and a Claude one stored with no source. *)

val listed_since :
  Mesh_identity.registry -> Mesh_identity.incarnation list option -> read_at:float option -> Mesh_identity.incarnation list option

(** The holder carried across an in-place stop. Deliberate divergence from
    respawn.py: [stop_agent_if] gives the session a new [created] and keeps
    its nonce, so in Python the entry bound to the old [created] stops
    matching the listed incarnation and no longer holds its conversation for
    a launch ({!claim_change} answers [`Active] instead of [`Held]) until the
    agent is started again. The OCaml restart adds a copy of that entry
    bound to the new [created] as soon as the stop is acknowledged, and
    keeps the entry of the old [created] as Python does: a launch claim
    finds the holder whether its host list was read before or after the
    stop. The copy is removed when the start is known not to have happened.

    Pre: [stopped] is the incarnation the stop was sent for, with its
    [created]; [created] is the one the host answered.
    Post: at most one entry added, right after the active entry holding an
    id of [stopped]: the same entry naming [created] (and its nonce when it
    knows its [created]; an entry keyed by the nonce alone gives a copy keyed
    by [created] alone, which every host list read after the stop matches,
    with or without the nonce), stamped [observed_at = now] (it counts as
    written after the read of a listing read before the stop). No entry is
    changed or removed: the old one is pruned by the listings as in Python.
    Nothing is added, and [Ok (_, None)] returned, for a contested entry, no
    entry, or when an entry already names [created]. [Error Registry_full],
    and nothing changed, when the registry already has
    {!Mesh_identity.max_entries} entries: one more would be past what a read
    keeps, which drops the last ones by file position, a live holder among
    them; no entry is evicted to make room (without a host list, no entry is
    known not to hold a running conversation), and the restart starts
    nothing ([not_started_again]). Until the old entry is pruned, two entries
    of two incarnations of one session hold the id. {!record_change}
    [~carried] keeps the entry added whatever a host list recorded while the
    restart is outstanding, and after it settled ({!settled}) from the host
    lists read before the carry, so that such a list recorded more than
    {!Mesh_identity.grace} later never drops the holder of a started agent;
    a host list read after the carry prunes it as Python prunes any entry. *)
module Holder_carry : sig
  type t
  (** The entry added, and whether its restart is outstanding. *)

  type refusal = Registry_full

  val carry :
    Mesh_identity.registry ->
    stopped:Mesh_identity.incarnation ->
    created:float ->
    now:float ->
    (Mesh_identity.registry * t option, refusal) result

  val kept : t -> Mesh_identity.incarnation
  (** The incarnation of the entry added. *)

  val settled : t -> t
  (** The carry once its restart ended with the start acknowledged or left
      uncertain (the entry stays): it then covers only the host lists read
      before the carry. *)

  val covers : t -> read_at:float -> bool
  (** Whether {!record_change} keeps the entry added for a host list read at
      [read_at]: always while outstanding; once settled, when [read_at] is
      not after the carry. *)

  val retained : Mesh_identity.registry -> t -> bool
  (** Whether the wiring must keep passing the carry to {!record_change}
      after writing [registry]: outstanding, or settled and its incarnation
      still has an entry (once pruned by a host list read after the carry,
      no stale list can drop it any more). *)

  val release : Mesh_identity.registry -> t -> Mesh_identity.registry
  (** Without the entry added, when the registry still holds it unchanged;
      otherwise (a claim or a listing changed it since) the registry as it
      is. *)
end

val record_change :
  carried:Holder_carry.t list ->
  mesh:json list ->
  nonces:((json * json) * string) list ->
  seen:(json * json) list ->
  after:state ->
  now:float ->
  read_at:float ->
  Mesh_identity.incarnation list * (Mesh_identity.registry -> Mesh_identity.registry)
(** [_record_identities]: the listed incarnations (to remember for the hook
    claims that follow) and the change to apply to the registry. [carried]
    (none: as Python): the carries the wiring retains
    ({!Holder_carry.retained}); the change keeps as if listed the entry of
    each one that {!Holder_carry.covers} [read_at], so that a host list read
    before a stop and recorded more than {!Mesh_identity.grace} after its
    carry drops the holder neither before the start nor after it. *)

type claim_input = {
  c_session : json;  (** {name, created, nonce} *)
  c_agent : string;
  c_id : string;
  c_source : string;
  c_evidence : string;
}

val claim_change :
  claim_input ->
  live:Mesh_identity.incarnation list option ->
  listed:Mesh_identity.incarnation list option ->
  read_at:float option ->
  fill_only:bool ->
  now:float ->
  ((Mesh_identity.registry -> Mesh_identity.registry * bool) option)
(** [claim_identity]'s change: [None] for an invalid claim; else a function
    giving the registry and whether the launch is held (an active entry of
    another listed incarnation holds the id: nothing is written). *)

val claim_outcome :
  claim_input -> held:bool -> Mesh_identity.registry -> [ `Held | `Active | `Contested ] option

(** The newest host list recorded, for the hook claims that follow. *)
module Listed_memo : sig
  type t

  val empty : t
  val fresh_seconds : float

  val keep : t -> order:float -> read_at:float -> Mesh_identity.incarnation list -> t
  (** Unless a newer read is kept. *)

  val recent : t -> monotonic_now:float -> (Mesh_identity.incarnation list * float) option
end

(** [update_identities]: apply a change under the lock and decide the write. *)
module Registry_update : sig
  type read =
    | Missing
    | Read of { registry : Mesh_identity.registry; writable : bool; dropped : bool }
        (** [dropped]: the file was refused (not private, too large, corrupt)
            and reads as empty: it is replaced by the next write. *)

  val decode : string -> Mesh_identity.registry * bool * bool
  (** [_decoded_identities]: (registry, writable, corrupt). *)

  type decision =
    | Keep of Mesh_identity.registry  (** Nothing to write. *)
    | Refuse_newer of Mesh_identity.registry
        (** A newer version holds the file: never replaced ([required]
            callers fail). *)
    | Write of { before : Mesh_identity.registry; after : Mesh_identity.registry }

  val decide :
    read -> migrated:(unit -> Mesh_identity.registry) -> (Mesh_identity.registry -> Mesh_identity.registry) -> decision
end

(** {1 Store} *)

module type STORE = sig
  type t

  val with_lock : t -> (unit -> 'a) -> 'a
  (** Serialises read-modify-write within the process (Python's [_lock]). *)

  val read : t -> [ `Missing | `Unreadable | `Text of string ]

  val write_best_effort : t -> string -> bool
  (** A failure is logged and reported as [false]. *)

  val write_required : t -> string -> (unit, string) result
  (** With a sync of the directory. *)
end

(** What the PTY host answered to a list. *)
type host_answer = No_answer | Answered of { mesh : json list; seen : (json * json) list option; host : json }

module Make (S : STORE) : sig
  val current : S.t -> state
  val current_checked : S.t -> (state, [ `Unreadable ]) result
  val restorable : S.t -> usable:usable -> Mesh_identity.registry -> json list

  val record : S.t -> host_answer -> now:float -> state * bool
  (** The snapshot after the listing and whether the file holds it. While
      the host does not answer nothing is written and [false] is returned:
      an empty answer from a failed list must not turn sessions into
      offers. *)

  val drop_lost : S.t -> string list -> required:bool -> (unit, [ `No_such_offer | `Write_failed of string ]) result
  val forget_live : S.t -> string -> json option -> unit
  val rename_folder : S.t -> old_name:string -> new_name:string -> (unit, string) result

  val begin_restoring :
    ?ordinary_resumed:bool -> ?ordinary_reason:string -> ?artifacts_empty_confirmed:bool -> S.t -> Restore.unmarked Restore.offer -> Nonce.t -> (Restore.intent Restore.offer, [ `No_such_offer | `Write_failed of string ]) result
  (** Durable before the session is created: only a required write gives the
      intent. *)

  val bind_restoring :
    ?target_name:Name.t -> S.t -> Restore.intent Restore.offer -> created:json -> (Restore.bound Restore.offer, [ `No_such_offer | `Write_failed of string ]) result

  val bind_restoring_target :
    S.t -> Restore.bound Restore.offer -> Name.t -> (Restore.bound Restore.offer, [ `No_such_offer | `Write_failed of string ]) result

  val mark_restoring_sent :
    S.t -> Restore.intent Restore.offer -> (Restore.intent Restore.offer, [ `No_such_offer | `Write_failed of string ]) result

  val mark_restoring_org :
    S.t -> Restore.bound Restore.offer -> string -> (Restore.bound Restore.offer, [ `No_such_offer | `Write_failed of string ]) result

  val withdraw_restoring : S.t -> Restore.intent Restore.offer -> (unit, [ `No_such_offer | `Write_failed of string ]) result

  val rebind_offer :
    S.t ->
    usable:usable ->
    Mesh_identity.registry ->
    expected ->
    original:entry ->
    Account.t ->
    Revision.t ->
    (unit, [ `Offer_changed | `Write_failed of string ]) result
end
