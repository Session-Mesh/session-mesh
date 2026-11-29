(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Which session changes deserve a push notification (port of [notify.py]).

    A [Watcher.t] is an immutable value: {!changes} returns the events due for
    one listing and the next watcher. The clock is an argument; nothing here
    reads one.

    Contract of {!changes}:
    - Pre: [now] is the caller's clock reading for this poll;
    - Post: a session seen for the first time yields no event; an unreadable
      status ([None]) changes nothing; one event per kind and session at most
      every {!spacing} seconds; an event held back by the spacing is not lost
      (the [asking] flag and the idle start stay set) and goes out at a later
      poll while the session is still in that state;
    - Post: every id absent from the listing is forgotten (it is first sight
      again if it returns). *)

module Session_id : sig
  type t

  val of_string : string -> t
  val to_string : t -> string
  val compare : t -> t -> int
end

type status =
  | Waiting
  | Busy
  | Idle
  | Shell
      (** claude's turn is over but a background shell it left still runs *)
  | Other of string  (** any other status string: not a turn end *)

type agent_type = Claude | Codex | Other_type of string | Untyped

type agent = {
  status : status option;
      (** [None]: the state file was unreadable this time *)
  said : string option;  (** [None] also stands for the empty string *)
  waiting_for : string option;
      (** unlike [said], the empty string is kept distinct from [None]: Python
          computes the question as [said or waiting_for], which is [""] when
          [waiting_for] is [""] and [said] is empty, and [""] differs from
          [None] when the question changes *)
  title : string option;
  name : string option;
  kind : agent_type;
}

type session = {
  id : Session_id.t;
  label : string option;
  name : string option;
  agent : agent;
}

type decode_error =
  | Not_an_object
  | Missing_id
  | Bad_field of string
      (** a field present with a type the Python code never meets *)

val session_of_yojson : Yojson.Safe.t -> (session option, decode_error) result
(** [Ok None] for a session without agent or with an empty agent object (Python
    skips both). *)

val listing_of_yojson : Yojson.Safe.t -> (session list, decode_error) result
(** [{"mesh": [...], "external": [...]}], mesh sessions first, as [changes]
    walks them. A missing list is empty. *)

type event_kind = Event_waiting | Event_question | Event_finished

type event = {
  id : Session_id.t;
  kind : event_kind;
  label : string;  (** the owner's label or the agent name, never its title *)
  full_label : string;
  type_name : string;
  detail : string option;
}

type t

val empty : t
val changes : t -> now:Instant.t -> session list -> event list * t

(** {2 Constants} *)

val settle_seconds : agent_type -> float
val spacing : float
val title_max : int
val body_max : int

(** {2 Wire messages} *)

type wire = {
  title : string;
  body : string;
  id : Session_id.t;
  wire_kind : event_kind;
}

val wire_to_yojson : wire -> Yojson.Safe.t
val kind_to_string : event_kind -> string

val minimal : event -> wire
(** The default form: label and kind only, nothing the agent wrote. *)

val detailed : event -> wire
val message : event -> detail:bool -> wire

val clip : string -> int -> string
(** Collapse Unicode whitespace as Python's [str.split] and truncate to [n] code
    points with an ellipsis. *)

(** {2 Introspection for tests} *)

val tracked : t -> Session_id.t list
