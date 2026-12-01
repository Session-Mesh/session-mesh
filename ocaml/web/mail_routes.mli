(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The agent mail routes that write the mailbox, wake an agent or hold a Pi
    stream, answered on the wake owner ({!Mail_wake}):

    - agent ([Session_token_only]): [GET /api/agent-mail/@self/inbox],
      [POST .../read], [.../send], [.../reply], [.../ack],
      [GET .../pi-wakes] (an NDJSON stream), [POST .../pi-wake-ack];
    - owner's browser ([Owner_browser]): [GET /api/agent-mail/overview],
      [POST /api/agent-mail/consent/{request_id}/decision],
      [POST /api/agent-mail/consent/revoke].

    Each handler runs [server.py]'s checks in its order: the body
    ([json_object], 1 MiB) and its closed field set, then the caller's
    incarnation in the live list ([_agent_mail_context]), then the mailbox
    call; a write that may wake someone triggers the dispatcher, and [send] and
    [reply] record a flow event ([_flow_record]). Python's [TypeError] for an
    unhashable [kind] or [decision] is its 500.

    Bound by [web/test/front_wake_web.exe] only: [mesh-web] keeps them
    forwarded while [server.py]'s dispatcher owns the mailbox's wakes. *)

type backends = {
  wake : Mail_wake.t;
  host : Yojson.Safe.t -> Host_request.outcome;  (** [server.host] *)
  flow_record : string -> unit;
      (** [_flow_record] with the event's JSON text: best effort *)
}

val routes : backends -> Route_handler.native list
(** The ten routes, in registry order. *)
