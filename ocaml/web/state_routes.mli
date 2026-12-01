(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The session list and the hook events answered on the state hub
    ({!Front_state}): [GET /api/sessions] ([api_sessions], [Owner]) and
    [POST /api/event] ([api_event], [Agent]).

    {b Not bound by [mesh-web] yet.} While [server.py] runs behind the front,
    its listing applies its own [EventState] before it writes the recovery
    snapshot, and its round writes that snapshot and the organisation: an
    event answered here would be missing from [server.py]'s listing, and a
    second round would be a second writer of those files. The two routes
    move together with the listing producer, the board and demo open
    requests and [GET /api/portfolio/diff/{selector}] (the listing mints its
    selectors), in the step where the front becomes the only owner. Until
    then only the test server of [web/test] binds them.

    [api_event]'s checks run in [server.py]'s order: the token bucket (429,
    before the body is read), the body (413 over 8192 bytes, 400), the
    session's agent from the PTY host's list (its 400 or 503), the foreign
    check, Pi's foreground check, then duplicate, stale or applied. An
    applied [done] triggers the wake dispatcher; a turn that starts after a
    [done] withdraws a pending notice's Enter ([cancel_submit]); last, the
    conversation a hook reported is claimed ({!Front_state.claim}). *)

val routes :
  Front_state.t ->
  client_version:(unit -> string) ->
  sessions_wait:float ->
  wait_complete:bool ->
  Route_handler.native list
(** [sessions_wait]: [MESH_SESSIONS_WAIT] ({!sessions_wait_setting});
    [wait_complete]: [MESH_TEST_SESSIONS_COMPLETE=1]. *)

val sessions_wait_setting : string option -> float
(** [_wait_setting]: one to six digits, optionally a dot and digits, in
    seconds; else 2. *)

val event_routes : Front_state.t -> Route_handler.native list
(** [POST /api/event] alone. *)
