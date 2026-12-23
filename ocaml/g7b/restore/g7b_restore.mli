(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Restoring lost sessions (server.py [api_restore], [restore_one],
    [restore_exact], [api_restore_discard]): never two agents on one
    conversation, never a second shell for one offer.

    The page path holds the conversation (the running set, then the recent
    table) and the offer ([offer_held]) whenever a creation was sent and its
    outcome is unknown. The guarded path ([expected]) writes its intent (the
    nonce the session will carry) durably {e before} the creation: a retry
    finds the session by that nonce and completes without a second shell.
    [Intent] is that write's proof: the exact creation requires it. *)

type json = Yojson.Safe.t

(** The intent of a guarded restore recorded in the snapshot: built only by
    a successful [begin_restoring], or read back from the offer's
    [restoring] marker. *)
module Intent : sig
  type t = private { nonce : string; created : json option }
end

(** In-process state shared by the restore requests ([app] state and
    [HELD_OFFERS]). *)
module State : sig
  type t

  type recent = {
    recent : unit -> string list;  (** [recent_conversations(app)] *)
    remember : string list -> unit;  (** [remember_conversations(app, ...)] *)
  }
  (** [app["recent_conversations"]] kept by another owner of the process
      (the History resume shares it). *)

  val create : ?recent:recent -> unit -> t
  (** [recent]: the set of recently started conversations this state reads
      and writes; without it, a table of its own, kept 120 s. *)
end

type mail = Moved of bool | Mail_error | Forge_watch_error | Both_transfer_errors
val intent_write_failure : string

module type ENV = sig
  include G7b_host.HOST
  include G7b_host.CLOCK

  type context

  val sessions : unit -> json G7b_error.r
  (** [sessions(organisation_lock=...)]: [{"mesh": [...], "external": [...]}]. *)

  val declared_accounts : unit -> unit G7b_error.r
  val resuming_conversations : unit -> string list

  val lost_entry : string -> json option G7b_error.r
  val unavailable_pi_profile_offer : json -> bool
  val restore_identity : json -> (json * string option) G7b_error.r
  (** [respawn.restore_identity]: the registry's conversation. *)

  val restore_identity_on_disk : json -> (json * string option) G7b_error.r
  (** [_restore_identity]: the registry's, then looked for on disk. *)

  val by_rank : string list -> string list G7b_error.r
  val drop_lost : string list -> required:bool -> unit G7b_error.r
  val offer_mismatch : json -> json -> string list G7b_error.r
  val parse_expected : json -> (json, string) result

  val begin_restoring : ?ordinary_resumed:bool -> ?ordinary_reason:string -> ?artifacts_empty_confirmed:bool -> string -> json -> string -> unit G7b_error.r
  val mark_restoring_sent : string -> json -> string -> unit G7b_error.r
  val mark_restoring_org : string -> json -> string -> string -> unit G7b_error.r
  val durable_page_resumes : unit -> bool
  val artifact_required : string -> json -> bool
  val pending_watches : json -> bool
  val organization_untouched : string -> json -> bool
  val artifact_transfer : string -> json -> string -> json -> bool
  val artifact_remove : string -> json -> unit
  val bind_restoring : string -> json -> string -> string -> json -> unit G7b_error.r
  val clear_restoring : string -> json -> unit G7b_error.r
  (** The three intent writes: an [Os_error] (an [OSError] or a
      [LookupError]) is the caught failure. *)

  val new_nonce : unit -> string
  val native_profile_mode : unit -> bool
  val validate_default_restore : known_agent:string -> revision:json -> unit G7b_error.r

  val default_root_listable : known_agent:string -> bool
  (** [_default_root_listable]: whether the default account's folder (and its data folder, when
      present) can be listed, so that a transcript missing from it is known to be gone. *)

  val verified_restore_context : ?empty:bool -> json -> context option G7b_error.r
  val first_interaction : json -> string
  val context_present : context -> bool
  val resume_argv : json -> context option -> string list G7b_error.r
  val new_session : ?before_send:(unit -> unit G7b_error.r) -> G7b_launch.start -> string G7b_error.r

  val transfer_mail : json -> json -> json -> mail G7b_error.r
  (** Transfer forge watches and [agentmail.transfer_incarnation(old, new)].
      Either failure keeps the restoration offer. *)

  val mail_retention_ended : json -> bool
  val board_transfer : string -> json -> string -> json -> unit G7b_error.r
  val board_store_ready : string -> json -> bool G7b_error.r
  (** [_board_store_ready]: whether the board store answers a read of the offered identity's board
      ([board.revisions] under its lock). [Ok false] is a [BoardStorageError]; any other failure is
      an [Error]. Read before the session is created. *)

  val board_remove : string -> json -> unit G7b_error.r
  (** [_forget_board]: a [BoardStorageError] or [ValueError] of the store is logged by the
      implementation and is [Ok ()]; any other failure is an [Error]. *)
  val purge_board : string -> unit
  val organize_view_folders : json -> json G7b_error.r
  val organize_apply : json -> json -> unit G7b_error.r
  (** A [Crash] ([ValueError]) or an [Os_error] is reported as "organisation
      not restored". *)

  val with_lock : [ `Restore | `Organisation ] -> (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  (** [app["restore_lock"]] and [app["organisation_lock"]], at the Python's
      scopes: the whole page or guarded request, and each offer's
      assignment. Released however [f] ends, an exception included. *)

  val log : string -> unit
end

module Make (E : ENV) : sig
  val restore : State.t -> body:string -> G7b_body.reply G7b_error.r
  (** [api_restore] (the page path, or the guarded one with [expected]). *)

  val restore_exact : ?recovery:json -> State.t -> json -> json G7b_error.r
  val discard : body:string -> G7b_body.reply G7b_error.r
end

val restore_max : int
val names_of : json -> string list G7b_error.r
val not_relaunched_line : json -> string option -> string option
