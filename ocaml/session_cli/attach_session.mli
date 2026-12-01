(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** An attached terminal: the handshake with the PTY host and the loop that
    relays this terminal's input to the session and the session's output to this
    terminal ([run] of [bin/mesh-attach]).

    The terminal is put in raw mode for the loop and restored on every way out,
    after the modes a program in the session may have left on are turned off. *)

type outcome =
  | Detached
      (** Standard input ended, the terminal was closed or asked to stop
          ([SIGHUP], [SIGTERM]), or the session's shell exited ([X] frame):
          status 0. *)
  | Host_lost
      (** The connection to the PTY host ended: status
          {!Attach_text.lost_status}. *)
  | Interrupted
      (** [SIGINT]: the terminal is restored; the caller dies of the signal. *)

val handshake :
  socket:string ->
  name:string ->
  rows:int ->
  cols:int ->
  (Unix.file_descr, Pty_host.failure) result
(** The [attach] request, bounded by five seconds. The reply must be a control
    frame that is an object saying [ok: true] and carrying no [outcome];
    anything else is {!Pty_host.Protocol}. *)

val stream :
  Unix.file_descr ->
  stdin:Unix.file_descr ->
  stdout:Unix.file_descr ->
  size:(unit -> int * int) ->
  (outcome, Pty_host.failure) result
(** The loop over an attached connection, which it closes. [size] is read for
    each window change and sent as a resize frame. [Error] when the terminal
    cannot be set raw. *)
