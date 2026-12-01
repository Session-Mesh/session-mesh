(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [type_into] of [server.py]: type the answer of [/api/push/act] into a mesh
    session. One connection to the PTY host: [attach] (no size, so no
    resize), one [D] frame, the end of our side, then the replay the host
    sends is read and dropped until it closes (left unread, the host dropped
    the connection before taking the keystroke). Bounded by 5 s
    ([ptyhost.REQUEST_TIMEOUT]). *)

val type_into :
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  clock:_ Eio.Time.clock ->
  pty_socket:string ->
  name:string ->
  string ->
  (unit, string) result
(** [Error text]: the text after [Session unreachable: ], as Python's [str()]
    of the exception for a refused attach ([LookupError] of the host's
    [error]: its text, [None] when absent), a reply that is not a control
    frame ([invalid control reply]) and the time limit (empty); for a
    connection that failed, the text of OCaml's exception, where Python's is
    [OSError]'s ([[Errno 111] Connect call failed ...]). *)
