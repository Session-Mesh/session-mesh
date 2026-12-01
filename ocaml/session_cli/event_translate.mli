(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What [bin/mesh-event] makes of one agent hook: a bounded shadow event for
    [POST /api/event], or nothing.

    The functions are total and pure. Where the Python raises (an unhashable
    value looked up in a table) the translation raises {!Hook_failure}, which
    the program swallows exactly as it swallows every other failure. *)

type json = Yojson.Safe.t

exception Hook_failure of string
(** The message Python's exception would carry (printed only with
    [MESH_EVENT_DEBUG=1]). *)

(** The state a hook reports: the closed set of the envelope's [type]. *)
type kind = Working | Done | Error | Waiting_question | Waiting_permission

val kind_to_wire : kind -> string

(** Which agent's hook this invocation relays, from the command line. *)
type command =
  | Claude
  | Gemini
  | Vibe
  | Agy of string  (** The hook name, from the command line. *)
  | Copilot of string  (** Likewise. *)
  | Codex of string  (** The last argument: the notification as JSON text. *)
  | Unknown  (** Any other command line: no event, and no input is read. *)

val command_of_args : string list -> command
(** The arguments after the program name. *)

module Event_id : sig
  type t
  (** [<hook>:<value>] of at most 64 code points. *)

  val to_string : t -> string
end

module Detail : sig
  type t
  (** The [detail] object of an event: string fields in insertion order, whose
      compact UTF-8 JSON text (non-ASCII kept) is at most 2048 bytes. Built only
      by {!make}, which trims it. *)

  val limit : int
  val make : (string * string) list -> t
  val fields : t -> (string * string) list
  val encoded_size : t -> int
end

type envelope = {
  kind : kind;
  at : float;
  detail : Detail.t;
  id : Event_id.t option;
}

val to_text : envelope -> string
(** [json.dumps(event, separators=(",", ":"))]: keys [type], [at], [detail],
    then [id] when there is one; non-ASCII escaped. *)

val claude : json option -> at:float -> envelope option
val codex : json option -> at:float -> envelope option
val gemini : json option -> at:float -> envelope option
val agy : hook:string -> json option -> at:float -> envelope option
val copilot : hook:string -> json option -> at:float -> envelope option

val vibe : json option -> at:float -> envelope option
(** [None] input: the hook's text was not readable JSON. *)

val agy_answer : string -> string
(** What an agy hook prints: the decision for [Stop], [{}] for any other hook.
*)
