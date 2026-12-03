(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The push notifier's loop ([push_watcher] and [deliveries] of [server.py])
    on a {!Push_owner}.

    Every {!every} seconds: the subscriptions of [push.json]; none resets the
    watcher (subscribing later must not replay old changes) and ends the round;
    else the listing, the changes {!Mesh_server_state.Notify_watcher} finds in
    it, and for each change the minimal message to the devices without the
    details flag and the detailed one, with the answer buttons
    ({!Push_owner.issue}: the tokens [/api/push/act] redeems), to the others
    ({!Push_owner.send}). A round that fails (an unreadable listing, an
    exception) is logged and the next one runs.

    The watcher's state is updated as soon as the changes are computed, before
    any send: Python's [Watcher] is mutated in place by [changes], so a round
    that fails while sending keeps it too.

    {b Listing.} Given by the caller ([sessions()]'s answer, [{"mesh": [...],
    "external": [...]}]), [None] when it cannot be read. [mesh-web] gives it a
    round of its native listing producer ([Front_main]); the test server
    [web/test/front_push_web.exe] gives a test double (a file its test
    writes). *)

val every : float
(** [PUSH_EVERY]: 5 s. *)

type deps = {
  owner : Push_owner.t;
  listing : unit -> Yojson.Safe.t option;
  sleep : float -> unit;
  now : unit -> float;  (** [time.time()] *)
  log : string -> unit;
}

val run : deps -> 'a
(** Never returns; to be forked as a daemon fiber. Started only when
    [MESH_PUSH] is not ["0"] ([webpush.AVAILABLE]): the caller checks
    {!Push_owner.available}. *)

val round :
  deps ->
  Mesh_server_state.Notify_watcher.t ->
  Mesh_server_state.Notify_watcher.t
(** One round after the sleep, for the tests. *)
