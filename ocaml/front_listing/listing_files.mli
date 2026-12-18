(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The files a listing reads and writes, in the configuration folder
    ([meshpaths.CONF_DIR]), with the locks [server.py]'s modules take:

    - [mesh.json] (the owner's organisation, [organize.py]): BSD [flock] on
      [mesh.json.lock], the lock [mesh-rename] and [mesh-attach -l] take too;
    - [sessions-snapshot.json] (the recovery snapshot, [respawn.py]): a lock
      within this process only, as Python's [_lock];
    - [session-identities.json] (the identity registry): [lockf] on
      [session-identities.json.lock], as Python and [Mesh_identity];
    - [management-sessions.json] (the witnessed stops, [management.py]): a lock
      within this process;
    - [conversation-names.json] (the conversation-name registry, through
      [Conversation_protocol] in process, as [mesh-history --conversation-names]
      does for Python).

    Writes replace a file atomically (temporary file, fsync, rename), mode 0600,
    as [fsutil.atomic_write]. *)

type json = Yojson.Safe.t
type t

val create :
  conf_dir:string ->
  wall:(unit -> float) ->
  mono:(unit -> float) ->
  log:(string -> unit) ->
  t

val conf_dir : t -> string

(** {1 Organisation} *)

val organisation :
  t ->
  prune:bool ->
  ?read_at:float ->
  Organize_core.live ->
  (Organize_core.view, string) result
(** [organize.view]. *)

(** {1 Recovery snapshot and identity registry} *)

val provisional : t -> ((string * json) * json) list
(** [respawn.provisional]. *)

val mail_offers : t -> now:float -> json list option
(** [respawn.mail_offers]: the incarnations a restore may still bring back
    ([{id, created, agent}], the live entries of the snapshot file and the lost
    ones of the last 24 hours), whose mail must not be pruned; [None] when the
    file cannot be read. Read from the file, nothing written. *)

val watch_offers : t -> now:float -> json list option
(** The live and lost snapshot identities within the recovery retention window. *)

val identities : t -> Mesh_identity.registry
(** [respawn.identities()]: the registry on disk, or what a first run migrates
    from the snapshot when there is no file. Nothing written. *)

val restorable : t -> json list
(** [respawn.restorable]: the offers as the snapshot holds them, nothing
    written. *)

val management_lost : t -> now:float -> json list

val record :
  t ->
  mesh:json list ->
  host:string option ->
  seen:(json * json) list ->
  nonces:((json * json) * string) list ->
  order:float ->
  json list * bool
(** [respawn.record] with [listed] true: the snapshot after the listing (written
    when it changed, a failure logged), the identity registry updated, then the
    public offers and whether the file holds the recorded state. *)

val claim : t -> Front_state.claim -> unit
(** [respawn.claim_identity] with source [hook] (the conversation a hook of the
    session's own agent reported), compared with the newest host list {!record}
    kept (none when older than [LISTED_FRESH]). Best effort: a failure is
    logged. *)

(** {1 Witnessed stops} *)

val management :
  t -> 'a Management_ledger.listing -> recovery:json -> now:float -> json
(** [management.snapshot]. *)

(** {1 Conversation names} *)

val observe_names :
  t -> json list -> listed:bool -> now:float option -> json list
(** [_observe_names] with [project] true: each row with its [aliases]. A
    registry that cannot be decoded gives every row no alias (logged); any other
    failure raises, as Python's [RuntimeError]. *)

val usable : string -> bool
(** [respawn.usable]: the directory exists. *)

(** {1 Launch claims} *)

val claim_launch :
  t ->
  session:json ->
  agent:string ->
  sid:string ->
  evidence:string ->
  live:json list ->
  ([ `Held | `Active | `Contested ] option, string) result
(** [respawn.claim_identity(session, agent, sid, "chosen", evidence,
    live=live, required=True)] under the producer's identity lock: [Error] (the
    text of Python's [OSError]) when the claim is not durably written; [Ok
    None] for an invalid claim or one that leaves the launch's incarnation
    without this id. [live]: the host's list as [{name, created, nonce}]. *)

val forget_identity : t -> session:json -> (unit, string) result
(** [respawn.forget_identity(session)]: the incarnation's entries dropped; a
    failed write is logged as Python's ([update_identities] not required). *)

(** {1 The conversation holder across an agent's stop} *)

type hold
(** A carry {!record} keeps while {!Respawn_snapshot.Holder_carry.retained}. *)

val hold_across_stop : t -> stopped:json -> created:float -> (hold option, string) result
(** [Respawn_snapshot.Holder_carry.carry] of the incarnation [stopped]
    ([{name, created, nonce}]) to [created], under the identity lock and
    written durably (as {!claim_launch}); [Ok None]: no entry to carry.
    [Error] for a full registry (nothing evicted) or a write not made: the
    caller starts nothing. *)

val release_hold : t -> hold -> unit
(** The start known not to have happened: the entry added removed (a failed
    write is logged) and the carry no longer kept. *)

val keep_hold : t -> hold -> unit
(** The start acknowledged or uncertain: the entry stays and the carry is
    settled. *)
