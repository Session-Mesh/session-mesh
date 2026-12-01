(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What the PTY host's socket shows, for [GET /api/config] ([_config_host]):
    which process listens on it, and what its [list] answers. *)

val identity : socket:string -> string option
(** [ptyhost.host_identity()] on Linux: ["<pid>:<start ticks>"] of the process
    listening on [socket], read from the connection's peer credentials
    ([SO_PEERCRED]) and [/proc/<pid>/stat]; [None] when it cannot be read. Off
    Linux, where [server.py] asks the host itself, [None]. A connection that
    does not complete at once is [None] where Python waits for it (5 s at most).
*)

val exe_name : string -> string option
(** [_exe_name(pid)] on Linux: the base name of [/proc/<pid>/exe]'s target, or
    [None]. *)

val answer :
  (module Term_session.PTY) ->
  clock:_ Eio.Time.clock ->
  G5_config_view.host_answer
(** [host({"op": "list"})] as [_config_host] sorts its outcomes: no connection
    is [Not_reached] ([HostNotReached]); a frame of another kind or bytes that
    are not JSON are [Bad_reply] ([HostBadReply]); a closed connection, a frame
    over its bound, the 5 s timeout and a refusal ([{"error": text}]) are
    [Failed] ([HTTPException]).

    {b violates} raises [Failure] for a refusal whose [error] is not a string
    ([HTTPBadRequest(text=...)] raises [TypeError]): the route answers
    aiohttp's 500. *)

val report :
  socket:string ->
  pty:(module Term_session.PTY) ->
  clock:_ Eio.Time.clock ->
  Yojson.Safe.t
(** [await _config_host()]: the identity, then the listing, then
    {!G5_config_view.host_report}. *)
