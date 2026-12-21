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

    {b Notifier.} {!Push_watcher} runs the loop of [push_watcher] on this
    owner ({!send}, {!subs}, {!issue}) over a listing given to it; [mesh-web]
    has no listing producer yet, so only a test server runs it. The HTTPS
    client is a dependency ([post]): {!Push_https} in the test servers, the
    hub's {!Front_state.Https} stub elsewhere (status 0, as an unreachable
    push service). *)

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

val send : t -> Yojson.Safe.t -> Mesh_webpush.Webpush.Subs.t -> int
(** [webpush.send_all(push_http, message, subs)]: the number of 2xx answers;
    each subscription the service refuses for good (401, 403, 404, 410) is
    removed from [push.json] by its own read-modify-write ([remove_sub]). *)

val notify : t -> Yojson.Safe.t -> int
(** Deliver a notification to the owner's currently subscribed devices. Returns
    the number of successful deliveries; zero leaves a caller's durable item
    eligible for retry. *)

val notify_pending :
  t -> already_sent:string list -> on_sent:(string -> bool) -> Yojson.Safe.t -> bool
(** Send only to subscriptions whose opaque fingerprint is not [already_sent].
    Call [on_sent] immediately for each successful delivery to persist its
    receipt. Return true after at least one successful receipt and when every
    still subscribed device has a receipt. *)

val subs : t -> Mesh_webpush.Webpush.Subs.t
(** [webpush.load_subs()]: the records of [push.json]. *)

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
