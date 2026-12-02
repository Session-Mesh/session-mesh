(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


(** Binding an old named restore offer to one exact native profile (server.py
    [api_restore_rebind_offers], [api_restore_rebind]): the owner's browser
    only, under the restore lock then the organisation lock. A preview
    checks the offer and the profile's copy of the conversation; a confirm
    names the offer's digest and the profile revision it saw, and the offer
    is rebound only after the profile and the conversation were checked
    again ([Revalidated.t]). *)

type json = Yojson.Safe.t

(** The offer, account and revision checked a second time just before the
    rebind: built only by [rebind]'s confirm path. *)
module Revalidated : sig
  type t = private { expected : json; entry : json; account : string; revision : json }
end

module type ENV = sig
  type owner
  (** That the caller is the owner's browser ([_require_owner_cookie]):
      only the front's guard makes one. *)

  val with_restore_lock : (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  val with_organisation_lock : (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  val legacy_rebind_offers : unit -> json G7b_error.r

  val parse_expected : json -> (json, string) result G7b_error.r
  (** [respawn.parse_expected]: [Error text] for its [ValueError]. *)

  val lost_entry : json -> json G7b_error.r
  val offer_mismatch : json -> json -> json G7b_error.r
  (** [respawn.offer_mismatch], applied to the {e resolved} entry. *)

  val restore_identity : json -> (json * json) G7b_error.r
  (** [(resolved entry, reason)]. *)

  val profile_launch_context : account:string -> agent:json -> revision:json -> json G7b_error.r
  (** [_profile_launch_context]: the context, or [null]. *)

  val conversation_found_in_root : root:json -> data:string -> pattern:string list -> bool G7b_error.r

  val rebind_offer : Revalidated.t -> [ `Rebound | `Lookup_error ] G7b_error.r
  (** [respawn.rebind_offer]; [`Lookup_error] for its [LookupError]. *)
end

val offer_digest : json -> string
(** sha256 of [json.dumps(entry, sort_keys=True, separators=(",", ":"), ensure_ascii=True)]. *)

val conversation_layout : string -> json -> string * string list
(** The data folder and the transcript glob of [_conversation_layout]
    (claude, codex). *)

module Make (E : ENV) : sig
  val offers : E.owner -> G7b_body.reply G7b_error.r
  val rebind : E.owner -> body:string -> G7b_body.reply G7b_error.r
end
