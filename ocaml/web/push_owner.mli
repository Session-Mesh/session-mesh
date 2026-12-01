(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner of the push notifier's state, for the step where the front is the
    only server: [vapid.pem] (created once, then kept in memory as [webpush]
    keeps [_key]), [push.json] (every read-modify-write under one lock, as
    [_subs_lock]) and the answer tokens ([ACTIONS]).

    {b One writer.} [push.json] is only guarded by a lock inside one process;
    while [server.py] runs, its notifier writes the file (a refused
    subscription is dropped), so [mesh-web] does not instantiate this owner:
    the [/api/push/*] routes stay forwarded there. The test server
    [web/test/front_push_web.exe] does, with no [server.py] behind it.

    {b Not yet here:} the notifier loop ([push_watcher]: every 5 s, the
    listing's changes to every subscribed device) needs the native listing
    producer ({!Front_state.PRODUCER}); until it runs here no answer token is
    issued, so [/api/push/act] can only refuse. The HTTPS client is a
    dependency: the front gives the hub's {!Front_state.Https} stub, which
    sends nothing (status 0, as an unreachable push service). *)

type t

type deps = {
  conf_dir : string;
  getenv : string -> string option;  (** read once, at {!create} *)
  post : url:string -> headers:(string * string) list -> body:string -> int;
      (** one POST to a push service: its status, 0 when not reached (the
          front gives {!Front_state.Https}'s stub: 0) *)
  random : int -> string;
  now : unit -> float;
  log : string -> unit;
}

val create : deps -> t

val available : t -> bool
(** [webpush.AVAILABLE]: [MESH_PUSH] is not ["0"]. *)

val answer_buttons : t -> bool
(** [ANSWER_BUTTONS]: [MESH_ANSWER_BUTTONS=1] at startup. *)

val public_key : t -> (string, [ `Unreadable_key ]) result
(** [webpush.public_key]: the key of [vapid.pem], created when the file does
    not exist, never replaced when it is unreadable. *)

val add : t -> Mesh_webpush.Webpush.Subscription.t -> detail:bool option -> bool
(** [add_sub]: the flag stored. *)

val set_detail : t -> string -> bool -> bool
(** [set_detail]: whether the endpoint was subscribed. *)

val remove : t -> string -> bool
(** [remove_sub]. *)

val send_test : t -> Mesh_webpush.Webpush.Subscription.t -> int
(** [send_all(push_http, {"title": "Session Mesh", "body": "Notifications
    enabled.", "id": ""}, [sub])]: the number of 2xx answers; a subscription
    the service refuses for good is dropped from [push.json]. *)

val issue : t -> message:Yojson.Safe.t -> session:Yojson.Safe.t -> Yojson.Safe.t
(** [with_actions] for the notifier: the message with a single-use [token]
    (18 random bytes, base64url) and its [actions], when [MESH_ANSWER_BUTTONS=1]
    and the session waits on a single-choice question. *)

val redeem :
  t ->
  token:string ->
  action:Yojson.Safe.t ->
  (Mesh_webpush.Webpush.Actions.entry * int, Mesh_webpush.Webpush.Actions.refusal) result
(** [ACTIONS.pop] then [int(action)]: the token is spent whatever follows. *)
