(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The grant policy of the local session extension (docs/local-extension.md,
    "Permissions"), as pure values: no clock, no file, no socket.

    A grant gives one paired client rights on one incarnation of a session,
    [(name, created)], compared exactly: no pattern, no prefix, and nothing
    carries to a later incarnation of the same name. The rights are [List],
    [Output] and [Replay]; [Output] needs [List], [Replay] needs [Output]. A value is immutable: every change returns
    a new [t]. *)

type t

val empty : t

type grant_error =
  [ `Invalid  (** A malformed client id or incarnation, or no right. *)
  | `Output_without_list  (** [Output] asked without [List]. *)
  | `Replay_without_output  (** [Replay] asked without [Output]. *)
  | `Limit  (** {!Lx_protocol.Bounds.grants_per_client} or [clients] reached. *)
  ]

val grant :
  t ->
  client:string ->
  Lx_protocol.session ->
  Lx_protocol.right list ->
  (t, grant_error) result
(** Set the client's rights on the incarnation to exactly [rights] (repeats
    ignored). Removing [Output] from a grant is a reduction: it moves the epoch
    on and ends the tickets of that grant. Removing [Replay] moves the epoch
    on too; it does not end a stream already admitted, whose history was sent
    at its start. *)

val revoke : t -> client:string -> Lx_protocol.session -> t
(** Remove the grant. Moves the epoch on when there was one. *)

val revoke_client : t -> client:string -> t
(** Remove every grant of the client (unpairing). *)

val retain_live : t -> live:Lx_protocol.session list -> t
(** Drop the grants of incarnations that are not in [live] (ended sessions). *)

val epoch : t -> int
(** A counter moved on by every reduction: revocation, removal of [Output],
    unpairing, retirement of ended incarnations. It never moves back. *)

val rights : t -> client:string -> Lx_protocol.session -> Lx_protocol.right list
(** In the order [List], [Output], [Replay]; [[]] without a grant. *)

val grants : t -> client:string -> int

type refusal = [ `Not_found | `Forbidden ]

val check :
  t ->
  client:string ->
  live:bool ->
  Lx_protocol.session ->
  Lx_protocol.right ->
  (unit, refusal) result
(** [`Not_found] when the incarnation is not live or the client may not list it:
    an absent session and an ungranted one give the same answer. [`Forbidden]
    when it may list it and asks for [Output] or [Replay] without it. A server
    checks [Replay] as well as {!admit} for an [output.open] that asks for a
    snapshot: [Output] alone never gives the history. *)

val visible :
  t ->
  client:string ->
  live:Lx_protocol.session list ->
  (Lx_protocol.session * Lx_protocol.right list) list
(** The live incarnations the client may list, in the order of [live], at most
    {!Lx_protocol.Bounds.list_rows}. *)

type ticket
(** An admitted output stream. *)

val admit :
  t ->
  client:string ->
  live:bool ->
  Lx_protocol.session ->
  (ticket, refusal) result
(** {!check} for [Output], and a ticket bound to this grant. *)

val still_admitted : t -> ticket -> bool
(** Whether the grant the ticket was admitted under still holds [Output]. False
    after a revocation, a removal of [Output] or an unpairing, even when the
    same rights were granted again since: a new grant needs a new stream. *)
