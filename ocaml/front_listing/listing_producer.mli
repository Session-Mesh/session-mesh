(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The native listing producer of the state hub ({!Front_state.PRODUCER}):
    [server.py]'s [produce_round] ([_listing] with the organisation lock, so
    [_list_sessions] reads and [_record_listing] re-reads the host and writes)
    and the I/O of [SessionsState._members].

    {b One writer.} A round writes the recovery snapshot, the identity registry,
    [mesh.json] (a prune), the witnessed-stop ledger and the conversation-name
    registry. [server.py]'s own round writes the same files while it runs: this
    producer must not run beside it (only the test server of [web/test] starts
    it; [mesh-web] does not).

    {b Order of a round} (Python's): describe the listed sessions and the
    external terminals ([Listing_describe], in a system thread); apply the hook
    state on the hub ({!Front_state.Expose}) and what the hooks reported
    ([Reported_state]); observe the conversation names; re-read the host, prune
    the organisation, record the snapshot and the identities (only for a read
    newer than the last recorded); the hook shadow report; the open queue;
    forget the board hints of sessions no longer live; management, resource
    observation, portfolio inventory with the diff selectors signed with the
    hub's key; the board signals.

    What other owners hold is given by {!providers}: until they move to the
    front, the test server gives empty values (no open request, no idle watcher,
    no wake line, no pending session request or mail consent); a server that
    binds the session actions provides the pending session requests
    ([Front_listing_wiring]). *)

type json = Yojson.Safe.t

type providers = {
  accounts : Listing_rows.accounts;
  opens : (string * json) list option -> json;
      (** [opens.snapshot(live)]: [None] prunes nothing by liveness *)
  moved : unit -> (string * json) list;  (** the idle watcher's [DONE] *)
  pending : int -> bool;  (** the idle watcher's [PENDING], by pid *)
  unconfirmed : unit -> (string * float) list;
      (** the wake lines nobody followed ([claude_wakes], [codex_wakes]) *)
  session_requests : unit -> json option;
  agent_mail_consent : unit -> json option;
  forge_watch_requests : unit -> json option;
      (** the pending forge watch requests ([forgeWatchRequests]) *)
  forge_watch : unit -> json option;
      (** [forgeWatch]: [{"enabled", "autoApprove"}] *)
  release_pruning : unit -> unit;  (** [agentmail.release_pruning] *)
  history_newest : Listing_routes.newest_for;
      (** [history.newest_for], for [_apply_history_identity]: the History
          index is another cluster's; the test server answers none. *)
}

val empty_providers : native_profile_mode:(unit -> bool) -> providers

type blocking = { run : 'a. (unit -> 'a) -> 'a }
(** Where blocking reads run ([Eio_unix.run_in_systhread]; the identity in
    tests). *)

type config = {
  hub : Front_state.t;
  host : Listing_host.t;
  files : Listing_files.t;
  describe : Listing_describe.t;
  observability : Listing_observability.t;
  portfolio : Mesh_project_reads.Portfolio.Store.t;
  observer : Mesh_project_reads.Portfolio.observer;
  root : string;  (** [server.ROOT]: where [_opam/bin] holds the observers *)
  home : string;  (** [Path.home()] *)
  agy_quiet : float;
  blocking : blocking;
  providers : providers;
}

val make : config -> (module Front_state.PRODUCER)

val make_with_held :
  config -> (module Front_state.PRODUCER) * (Front_state.host_read -> Front_state.listing)
(** {!make}, and a round for a caller that already holds the organisation lock
    ([sessions()] without [organisation_lock], which [live_where] runs under
    that lock): the same [_RECORDED], the organisation pruned and the snapshot
    recorded on the read given (Python's [_record_listing(data, read, order)]),
    the lock never taken again. Calling it without holding the lock races the
    lifecycle routes' writes. *)

val describe_with_hooks : config -> prune:bool -> json list -> json list
(** [_describe_with_hooks(listed, prune)]: the mesh rows of [list_sessions(listed,
    False)] (the organisation read without a prune) with the hook state
    applied on the hub ([expose] with [prune]: [false] for a list of some
    sessions only, the reported state, the
    Copilot hooks, the history identity), then the live OpenCode routes. For
    the lifecycle routes (a kill observes the conversation names first), from
    a fiber: the discovery runs in [blocking]. *)
