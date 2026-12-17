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
    [Output], [Replay], [Input] and [Resize]; [Output] needs [List], [Replay]
    needs [Output], [Input] and [Resize] need [List] alone: neither is implied
    by [Output], nor implies it. A value is immutable: every change returns
    a new [t]. *)

type t

val empty : t

type grant_error =
  [ `Invalid  (** A malformed client id or incarnation, or no right. *)
  | `Output_without_list  (** [Output] asked without [List]. *)
  | `Replay_without_output  (** [Replay] asked without [Output]. *)
  | `Input_without_list  (** [Input] asked without [List]. *)
  | `Resize_without_list  (** [Resize] asked without [List]. *)
  | `Limit  (** {!Lx_protocol.Bounds.grants_per_client} or [clients] reached. *)
  ]

val grant :
  t ->
  client:string ->
  Lx_protocol.session ->
  Lx_protocol.right list ->
  (t, grant_error) result
(** Set the client's rights on the incarnation to exactly [rights] (repeats
    ignored). Removing [Output], [Input] or [Resize] from a grant is a
    reduction: it moves the epoch on and ends the tickets of that right. Removing [Replay] moves the epoch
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
(** In the order [List], [Output], [Replay], [Input], [Resize]; [[]] without a
    grant. *)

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
    when it may list it and asks for another right it does not hold. A server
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
(** A use of one right ([Output], [Input] or [Resize]) bound to the grant of
    that right it was authorized under: an admitted output stream, or a
    writer of input or size. *)

val authorize :
  t ->
  client:string ->
  live:bool ->
  Lx_protocol.session ->
  Lx_protocol.right ->
  (ticket, refusal) result
(** {!check} for the right, and a ticket bound to its grant. [Invalid_argument]
    for [List] or [Replay], which have no ticket. *)

val ticket_right : ticket -> Lx_protocol.right

val admit :
  t ->
  client:string ->
  live:bool ->
  Lx_protocol.session ->
  (ticket, refusal) result
(** [authorize] for [Output]. *)

val still_admitted : t -> ticket -> bool
(** Whether the grant the ticket was authorized under still holds its right.
    False after a revocation, a removal of that right or an unpairing, even
    when the same rights were granted again since: a new grant needs a new
    stream or writer. *)
