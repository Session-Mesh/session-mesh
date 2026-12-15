(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Local display contributions for an exact live session. *)

type row = {
  label : string;
  url : string;
  account : string option;
  tooltip : string option;
  revoke : string option;
      (** What the owner may stop from the row (a forge watch grant id:
          {!Mesh_mail_ids.Hex32}, 32 lowercase hex digits); [None] for every other connector. *)
  resume : string option;
      (** What the owner may resume from a stopped row (a forge watch grant id, as
          [revoke]); dropped when [revoke] is set. [None] for every other connector. *)
  automatic : bool;  (** Granted automatically; [false] for every other connector. *)
  not_watching_yet : bool;
      (** An approved forge watch whose watch is not active yet: its first or
          fresh baseline read is running, or failed and waits for the agent's
          next request. Kept only with [revoke]; [false] for every other
          connector. *)
  limit_reached : bool;
  restart_pending : bool;
      (** A forge watch stopped because its event history is full: it cannot be
          resumed. Kept only without [revoke] and [resume]; [false] for every
          other connector. *)
}

type 'session provider = 'session -> ('session -> row list)
(** A trusted connector adapter reads bounded local state for the identity
    established by the host. Its publication callback receives the
    revalidated session and checks current read authorization after all
    providers have finished reading. The callback
    must finish synchronously without yielding and return no row when
    authorization cannot be established. Neither phase may use the network
    or mutate connector state. *)

type 'session t
val empty : 'session t
val register : 'session t -> 'session provider -> 'session t
(** Install a contribution from an enabled provider during host composition. *)

type 'session prepared
val prepare : 'session t -> 'session -> 'session prepared

val rows : 'session prepared -> 'session -> row list
(** Publish up to 128 distinct validated HTTPS rows in deterministic order.
    The host checks a bounded prefix of each provider's output. *)
