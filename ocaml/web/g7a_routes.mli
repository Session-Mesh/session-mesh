(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Group G7a of the route port, the part the front answers itself:

    - [GET /api/update/notes], [GET /api/update/image] ([Owner_browser]): the
      PTY host's release notes and [mesh-platform update-image];
    - [GET /api/flow/events] ([Owner_browser]): [mesh-history --flow-read].

    Forwarded, with the reason:
    - [GET /api/sessions] and [POST /api/event]: the event state ([EventState])
      lives in [server.py]'s memory and the wake dispatcher, the push notifier
      and the listing all read it; the listing also signs the diff selectors
      with [server.py]'s per-process key;
    - [GET /api/push/key], [POST /api/push/subscribe], [POST /api/push/detail],
      [POST /api/push/unsubscribe]: they write [push.json] or create
      [vapid.pem], and [webpush.py] guards those files with an in-process lock
      only, while [server.py]'s notifier writes [push.json] too. One owner per
      state: they move with the notifier at the final cutover;
    - [POST /api/push/act]: its tokens are issued in [server.py]'s memory by the
      notifier. *)

type json = Yojson.Safe.t

(** What a helper program answered. *)
type program_answer =
  | Answered of { code : int; output : string }
      (** its exit code (negative for a signal) and what was read *)
  | No_answer  (** not installed, could not start, busy, too slow or too long *)

type backends = {
  same_origin : Request_view.t -> bool;  (** [same_origin(request)] *)
  update_notes : unit -> json option;
      (** [ptyhost.request({"op": "update_notes"})]; [None] when it raised *)
  update_image : string -> program_answer;
      (** [mesh-platform update-image] with this standard input: its whole
          output *)
  flow_read : unit -> program_answer;
      (** [_flow_run("read", b"")]: the first line of [mesh-history --flow-read]
      *)
}

val routes : backends -> Route_handler.native list
(** The three native routes, in registry order. *)

val real_backends :
  clock:_ Eio.Time.clock ->
  mgr:_ Eio_unix.Process.mgr ->
  pty:(module Term_session.PTY) ->
  getenv:(string -> string option) ->
  install_dir:string ->
  conf_dir:string ->
  proxy_trust:Origin.proxy_trust ->
  backends

val flow_write :
  clock:_ Eio.Time.clock ->
  mgr:_ Eio_unix.Process.mgr ->
  getenv:(string -> string option) ->
  install_dir:string ->
  conf_dir:string ->
  string ->
  program_answer
(** [_flow_run("write", event)]: [mesh-history --flow-write] with the event on
    its standard input, under the same four places as [--flow-read]
    ([FLOW_SLOTS]). *)
