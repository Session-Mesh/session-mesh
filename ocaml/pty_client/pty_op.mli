(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The PTY host operations the web server sends through [server.host], one
    constructor each, indexed by the type of its answer.

    {b Requests} are written as the Python dict literals of server.py are
    by [json.dumps]: same keys in the same order, so the bytes on the socket
    are the same ({!encode}).

    {b Answers} are read as the Python callers read the reply, never more
    strictly where the caller is lenient: a field the caller does not read is
    ignored (hosts and servers can be of different versions), a row the caller
    would skip is kept as {!Unreadable}, so that a count of matches is the
    Python's. Only what the caller would fail on is [Unexpected_reply]. *)

open Pty_value

(** A reply of the form the conditional operations answer. *)
type ack =
  | Acked
      (** exactly [{"ok": true}] ([_exact_host_ack(reply, True)]; also
          [reply == {"ok": True}] except for [{"ok": 1}], see {!decode}) *)
  | Not_acked  (** exactly [{"ok": false}] *)
  | Refused_because of string
      (** exactly [{"ok": false, "reason": <string>}] ([agent_refusal]) *)
  | Other_ack of Json.t  (** any other reply: not an acknowledgement *)

(** A row of a listing, or a value the caller's filter
    ([isinstance(row, dict) and ...]) would not select. *)
type 'a row = Row of 'a | Unreadable of Json.t

(** A row of [list] ([session_json]). [name] and [created] are what every
    caller reads; the others are read with [.get]. *)
type session = {
  name : Name.t;
  created : Created.t;
  meta : Json.t option;
  pid : int option;
  cwd : string option;
  activity : float option;
  last_input : float option;
  attached : int option;
  raw : Json.t;  (** the whole row, for the callers that pass it on *)
}

(** A row of [list_bound]. *)
type bound = { name : Name.t; creation_receipt : string; created : Created.t }

(** The reply of [stop_agent_if], as [_stop_agent] reads it. *)
type stop =
  | Stopped of Created.t
      (** [ok] is [true] and [created] a finite number: the new incarnation *)
  | Not_stopped of string
      (** the reason when it is [\[a-z_\]{1,40}], else ["refused"] *)

(** The reply of [cancel_submit]. *)
type cancel =
  | Cancelled of bool  (** [{"ok": true, "cancelled": b}] *)
  | Cancel_stale  (** [{"ok": false, "reason": "stale_incarnation"}] *)
  | Cancel_other of Json.t

(** The reply of [notify_if], as [agentwake] reads it. *)
type notify = {
  ok : bool;  (** [bool(result.get("ok"))] *)
  accepted : bool;  (** [result.get("accepted") is True] *)
  reason : string option;  (** [result.get("reason")] when a string *)
}

(** The binding of [stop_agent_if] to one agent process ([agent_pid],
    [agent_incarnation], optionally [agent_input_at]). *)
type process_binding = {
  agent_pid : int;
  agent_incarnation : string;
  agent_input_at : Created.t option;
}

(** The switch fence of [switch_input_acquire] and [switch_input_release]. *)
type fence = {
  name : Name.t;
  created : Created.t;
  creation_receipt : string;
  fence_id : string;
}

type _ t =
  | List : session row list t  (** [{"op": "list"}] *)
  | List_bound : bound row list t  (** [{"op": "list_bound"}] *)
  | New : {
      name : Name.t;
      cwd : string;
      command : string option;
      env : (string * string) list;
      meta : Json.obj;
    }
      -> unit t
      (** [{"op": "new", "name", "cwd", "command", "env", "meta"}]: the reply
          is not read ([_send_new]) *)
  | Kill_if : { name : Name.t; created : Created.t } -> ack t
  | Start_if : {
      name : Name.t;
      created : Created.t;
      command : string;
      meta : Json.obj option;
      fence_id : string option;
    }
      -> ack t
  | Stop_agent_if : {
      name : Name.t;
      created : Created.t;
      agent : string;
      fence_id : string option;
      process : process_binding option;
    }
      -> stop t
  | Cancel_submit : { name : Name.t; created : Created.t } -> cancel t
  | Notify_if : {
      name : Name.t;
      created : Created.t;
      agent : string;
      notification_id : string;
      count : int;
      through_seq : int;
      idle_since : Created.t;
          (** the last finished turn (a finite number of seconds, read and
              written back as {!Created}) *)
    }
      -> notify t
      (** As server.py's [wake_notify] sends it through [host()]:
          [wake_codex], [idle_generation] and [wake_socket] are taken out
          before, and a message without [idle_since] is never sent. *)
  | Switch_input_acquire : fence -> ack t
  | Switch_input_release : fence -> ack t
  | Processes : int list -> Json.t t
      (** [{"op": "processes", "pids": [...]}]: the reply is open JSON that
          each caller checks itself *)
  | Update_notice : Json.obj option t
      (** [_update_notice]: [update] when the reply's [ok] is [true] and
          [update] an object. Not judged ([ptyhost.request]); the caller
          answers a failure itself (it keeps the last notice), not with
          {!Pty_error.http_status}. *)
  | Update_notes : Json.obj option t
      (** [_update_notes]: [notes] when an object whose [body] is a string.
          Not judged; the route answers a failure as no notes (404), not with
          {!Pty_error.http_status}. *)

val request : _ t -> Yojson.Safe.t
(** The request object, keys in the order of server.py's literal. *)

val encode : _ t -> string
(** [json.dumps(request)] ({!Py_json.dumps} with Python's defaults). *)

val decode : 'a t -> Yojson.Safe.t -> ('a, string) result
(** The answer, from a reply [server.host] let through. [Error] names the
    shape expected. {b Divergence} [{"ok": 1}] or [{"ok": 1.0}] is
    {!Other_ack}, where Python's [reply == {"ok": True}] would hold (only
    [_exact_host_ack] callers refuse it there): a real host writes [true]. *)

val name : _ t -> string
(** The [op] text. *)
