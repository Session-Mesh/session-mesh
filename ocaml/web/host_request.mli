(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** One request to the PTY host and its reply: [ptyhost.request] as
    [server.host] calls it, for the project routes ([/api/projects/v1] and the
    project readers).

    {b pre} the request is a JSON value; it is written as [json.dumps] writes
    it, in one [C] frame. {b post} within the timeout (5 s,
    [ptyhost.REQUEST_TIMEOUT]), the one [C] frame of the reply, decoded as
    [json.loads] decodes it, then judged as [server.host] judges it.
    {b violators} a host that cannot be reached, closes early, answers another
    kind of frame, a frame over its bound, or text that is not JSON: all
    [Unreachable], which every caller answers with the same 503. *)

type json = Yojson.Safe.t

type outcome =
  | Reply of json
  | Refused of string
      (** a reply object whose [error] is a non-empty string: [server.host]
          raises [HTTPBadRequest(text=error)] *)
  | Refused_not_text
      (** a reply object whose [error] is true in Python and not a string:
          [HTTPBadRequest(text=...)] raises [TypeError] *)
  | Unreachable
      (** [HostNotReached], [HostBadReply], or the transport failed *)

val unreachable_text : string
(** ["ptyhost is not responding (systemctl --user start session-mesh-pty)"]. *)

val timeout : float

val request :
  (module Term_session.PTY) -> clock:_ Eio.Time.clock -> json -> outcome

val exchange :
  (module Term_session.PTY) -> clock:_ Eio.Time.clock -> json -> json option
(** [ptyhost.request] itself, unjudged: the decoded reply, [None] for every
    failure {!request} calls [Unreachable]. *)

val judge : json -> outcome
(** [server.host]'s judgement of a decoded reply (for the tests). *)
