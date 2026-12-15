(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Group G4 of the route port, the part the front answers itself: the agent
    mail routes that only read the mailbox ([agent-mail.json], under its BSD
    [flock], {!Mesh_agent_mail}) or the PTY host's list.

    - [GET /api/agent-mail/@self/peers] ([Session_token_only]):
      [api_agent_mail_peers];
    - [GET /api/agent-mail/consent] ([Owner_browser]): [api_agent_mail_consent];
    - [GET /api/agent-mail/messages] ([Owner_browser]):
      [api_agent_mail_messages].

    The other G4 routes stay forwarded to [server.py]: they write the mailbox in
    step with the wake dispatcher of [server.py] ([agent_wakes.mutate] and
    [trigger], an in-process lock and event), read in-process wake state
    ([claude_wakes], [codex_wakes]: [overview], [inbox]), prune under the
    in-process pruning hold ([read], [send], [reply], [ack]), or hold the Pi
    connections ([pi-wakes], [pi-wake-ack]). The front never adds, removes or
    changes an entry: as Python's reads do, it only sets an unreadable file
    aside or upgrades a legacy one, under the same lock ([peers] does not open
    the file).

    Each handler takes the proof of its route's class: binding one to a route of
    another class does not compile. *)

type json = Yojson.Safe.t

type backends = {
  host : json -> Host_request.outcome;  (** [server.host] *)
  mail : Mesh_agent_mail.t;
  blocking : 'a. (unit -> 'a) -> 'a;
      (** runs a call that may wait on the mailbox's lock ([asyncio.to_thread])
      *)
}

val routes : backends -> Route_handler.native list
(** The three native routes, in registry order. *)

(** {1 For the other agent mail routes ({!Mail_routes})} *)

type listing = { items : json list; listed_at : float }
(** The live identities ([items]) and a time taken before they were read
    ({!Mesh_agent_mail.Live.make}). *)

val live_of : listing -> Mesh_agent_mail.Live.t

val context :
  backends ->
  Auth.agent Auth.request ->
  Route_handler.context ->
  (json * listing, Json_api.reply) result
(** [_agent_mail_context]: the caller's [{id, created, agent}] and the live
    identities, or the reply [server.py] gives (the host's refusals, ["Invalid
    session list"], 403 for a session that has no mailbox). *)

val live_listing :
  backends -> Route_handler.context -> (listing, Json_api.reply) result
(** [_agent_mail_live(await host({"op": "list"}))]. *)

val failure : Route_handler.context -> Mesh_agent_mail.error -> Json_api.reply
(** [_agent_mail_failure]. *)

val identity_json : json -> Mesh_mail_ids.Identity.t option

val valid_item : json -> bool
(** [_valid_ptyhost_list_item]: one item of the PTY host's list shape. *)

(** {1 For the tests} *)

val mail_live : ?registry:Client_registry.t -> json -> (json list, unit) result
(** [_agent_mail_live]: the [{id, created, agent}] of each listed agent session
    that has a mailbox; [Error] when the reply does not have the PTY host's list
    shape ([_valid_ptyhost_list]). Client and notice membership derive from
    [registry], defaulting to the current compiled composition. An owned startup
    notice excludes a session from mail liveness; it never grants authority.
    @raise Invalid_argument
      for an agent field that Python cannot hash (its [TypeError], a 500). *)
