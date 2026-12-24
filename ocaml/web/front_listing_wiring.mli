(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The state hub with the native listing producer ({!Listing_producer}), and
    its routes: [GET /api/sessions] and [POST /api/event] (
    {!State_routes.routes}), and [GET /api/portfolio/diff/{selector}]
    ({!Portfolio_diff_route}) on the store the producer mints its selectors
    with.

    Bound by [mesh-web] ({!Front_composition}): the producer writes the
    recovery snapshot, the identity registry, the organisation, the
    witnessed-stop ledger and the conversation names; [server.py] behind the
    front ([MESH_FRONT=1], [MESH_FRONT_OWNS_STATE=1]) runs no snapshot loop
    and writes none of them. The open queue, the wake lines, the session requests
    and the mail consent are other owners': the producer gets empty values for
    them ({!Listing_producer.empty_providers}), but for the open queue (the
    hub's), the pending session requests, which the owner of the request
    store provides once it is built, the unconfirmed wakes, which the owner of
    the wakes provides ({!Mail_wake.unconfirmed}), and [history.newest_for],
    which the owner of the History index provides ({!wired}); the idle
    watcher's [pending] and [moved] are read from [idle]. *)

type wired = {
  hub : Front_state.t;
  control_fields : (string * (unit -> Yojson.Safe.t option)) list;
  routes : Route_handler.native list;
      (** [GET /api/sessions], [POST /api/event], the portfolio diff *)
  describe : prune:bool -> Yojson.Safe.t list -> Yojson.Safe.t list;
      (** the producer's [_describe_with_hooks]
          ({!Listing_producer.describe_with_hooks}) *)
  files : Listing_files.t;
      (** the producer's files (its identity registry, for the launch claims) *)
  sessions : unit -> Front_state.listing;
      (** [sessions()]: one more round of the same producer on a fresh host
          read; it takes the organisation lock (it may raise) *)
  sessions_held : unit -> Front_state.listing;
      (** [sessions()] for a caller that holds the organisation lock
          ([live_where]): the same producer, its records made on the read
          ({!Listing_producer.make_with_held}); it may raise *)
  provide_session_requests : (unit -> Yojson.Safe.t option) -> unit;
      (** the setter of the producer's [sessionRequests] read
          ([_read_extras]'s [session_requests.pending()] as the page shows it;
          [None] keeps the last value): until it is called, the producer reads
          [[]] *)
  provide_history_newest : Listing_routes.newest_for -> unit;
      (** the setter of the producer's [history.newest_for]
          ([_apply_history_identity]): until it is called, the producer guesses
          no conversation *)
  provide_unconfirmed : (unit -> (string * float) list) -> unit;
      (** the setter of the producer's [unconfirmed] read
          ([claude_wakes.unconfirmed() | codex_wakes.unconfirmed()], the
          [wake_unconfirmed] mark of a listed session): until it is called, no
          session is marked *)
  provide_accounts : (unit -> Front_config.accounts) -> unit;
      (** the setter of the producer's alias labels ([account_label] over
          [_ACCOUNTS]: the label the alias declares for the session's backend,
          else its own, else the id): until it is called, every label is the
          alias id *)
  provide_release_pruning : (unit -> unit) -> unit;
      (** the setter of the producer's [agentmail.release_pruning], called after
          a durable round (the PTY list was read and the snapshot with the
          restore offers written): until it is called, nothing is released *)
  provide_forge_watch :
    requests:(unit -> (Yojson.Safe.t, unit) result) option -> settings:Yojson.Safe.t -> unit;
      (** The pending requests reader ([forgeWatchRequests], read in a system
          thread; a failure is logged and keeps the last value) and the
          [forgeWatch] setting published at startup and after policy changes. Until this setter is
          called, the listing has no requests and reports
          [{"enabled": false, "autoApprove": false}] *)
}

val start :
  idle:Listing_idle.t ->
  wake_trigger:(unit -> unit) ->
  mail:Mesh_agent_mail.t ->
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  static_dir:string ->
  install_dir:string ->
  getenv:(string -> string option) ->
  wired
(** [idle]: what the idle watcher's owner publishes ([moved], [pending]).
    Create the hub with the front's effects (the host's list read by
    {!Listing_host}, with its identity) and start it with the producer.
    [mail] is the front's mailbox: the listing's [agentMailConsent] (the pending approval requests the page
    asks the owner about) is read from it, as [_read_extras] reads it.
    [wake_trigger] is [agent_wakes.trigger()] ({!Mail_wake.trigger} when the front owns the wakes, a
    no-op otherwise). *)
