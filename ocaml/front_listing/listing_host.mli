(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [_read_host]: one read of the PTY host's list, with the host's identity on
    both sides of it ([ptyhost.host_identity], by the peer credentials of the
    socket) and the wall clock at which the host listed.

    The reads are kept by their order, so that the producer finds the wall clock
    of a read it is given ({!listed_at}) without a field in
    {!Front_state.host_read}. *)

type t

val create :
  socket:string ->
  list:(unit -> Front_state.host_reply) ->
  wall:(unit -> float) ->
  mono:(unit -> float) ->
  t
(** [socket]: the PTY host's socket ([ptyhost.SOCK]); [list]: [{"op": "list"}]
    sent to it, as [ptyhost.request] answers. *)

val read : t -> Front_state.host_read
(** A reply that is not a list of valid items ({!Listing_rows.valid_host_list})
    or no reply is [listed = false] with no sessions. Blocks: identity probes
    connect to the socket. *)

val listed_at : t -> order:float -> float option
(** The wall clock after the read of this order, among the last 64 reads. *)

val identity : socket:string -> string option
(** [host_identity]: ["<pid>:<start ticks>"] of the process listening on
    [socket] (Linux), [None] when unknown. *)

val socket_exists : t -> bool
(** [ptyhost.SOCK.exists()]. *)
