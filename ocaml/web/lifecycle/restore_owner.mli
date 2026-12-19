(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [POST /api/restore] (server.py [api_restore], [restore_one], [restore_exact]):
    {!G7b_restore.Make} on the front's effects:

    - the listing producer the hub runs ([sessions()]: one more round on a fresh
      host read, which records the snapshot), its identity registry
      ([respawn.restore_identity]);
    - the recovery snapshot of {!Front_lifecycle} (offers, ranks, the restore
      intent) and the organisation ([organize.view], [organize.apply]);
    - the launch owner ({!Launch_owner}: [new_session], the alias cache and the
      profile helper) and the restore effects of {!Restore_launch} (the identity
      looked for on disk, the bound context, the resume command);
    - the board store ([board.revisions], [board.transfer]), the process's
      mailbox ([agentmail.transfer_incarnation]), the hub's board hints and
      opens;
    - the process's restore and organisation locks ({!App_locks}).

    {b Trust boundary.} A restore starts a process through the PTY host with a
    session token issued for its name and nonce, resumes a conversation chosen
    by the identity registry and the snapshot, and binds it to account folders:
    the checks are {!G7b_restore}'s and {!Restore_launch}'s, never two agents on
    one conversation, a bound offer resumed only from its exact root.

    The conversations held in the process ([app["recent_conversations"]] and
    the History resume's [HIST_RESUMING]) are one {!Conversation_holds.t},
    shared with the History resume ({!History_owner}) when one is given. *)

type t

val create :
  ?holds:Conversation_holds.t ->
  lifecycle:Front_lifecycle.t ->
  listing:Lifecycle_ends.listing ->
  launch:Launch_owner.t ->
  files:Listing_files.t ->
  sessions:(unit -> Front_state.listing) ->
  mail:Mesh_agent_mail.t ->
  has_forge_watches:(Mesh_mail_ids.Identity.t -> bool) ->
  transfer_forge_watches:(old_:Mesh_mail_ids.Identity.t -> new_:Mesh_mail_ids.Identity.t ->
                           (unit, Mesh_watch_store.error) result) ->
  view:View_accounts.t ->
  unit ->
  t
(** One per server: it holds the in-process state of the restores
    ([app["recent_conversations"]], [HELD_OFFERS]). [holds]: the process's
    recently started and resuming conversations, the History resume's too;
    without it, a set of its own and no resume. Nothing read or written. *)

val restore : t -> body:string -> G7b_body.reply G7b_error.r
(** [api_restore]: the page path ([{names}]) or the guarded one
    ([{names: [N], expected: {...}}]). [body]: at most {!G7b_body.body_max} + 1
    bytes. *)

val discard : t -> body:string -> G7b_body.reply G7b_error.r
(** [api_restore_discard] on the same effects ({!Lifecycle_ends.discard} runs
    it without the launch owner). *)

val rebind : t -> Front_lifecycle.owner_browser -> body:string -> G7b_body.reply G7b_error.r
(** [api_restore_rebind]: {!G7b_rebind.Make} on the same effects, under the
    process's restore then organisation locks. The offer is the snapshot's
    usable lost entry of the expected name, its conversation the one a
    restore resolves ([respawn.restore_identity]: the identity registry the
    listing producer reads, then the snapshot's); the profile context is the
    launch owner's helper ([_profile_launch_context], no revision for a
    preview); the transcript is looked for under the context's config root
    ({!Restore_launch.conversation_found_in_root}). A confirm rebinds the
    offer through {!Lifecycle_stores.Respawn} ([respawn.rebind_offer]: the
    registry read first, then the snapshot under the process's respawn lock,
    which the listing producer's snapshot writes take too). Nothing is
    started, no board or mail is carried.

    {b Trust boundary.} The proof is the owner's browser ([_require_owner_cookie]:
    the cookie, no Authorization header), built only by the route's guard. A
    confirm writes the account and the context revision a later restore
    resumes the conversation under: only for the unchanged offer whose
    conversation the registry does not contest, whose transcript is under the
    profile's root, with the revision the owner saw. *)
