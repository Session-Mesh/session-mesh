(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The client side of the PTY host's socket, as [ptyhost.py] speaks it to the
    command-line clients: framed requests and their replies, and the stream of
    an attached terminal.

    A frame is a kind byte, a big-endian length and the payload ([Mesh_wire]).
    Everything the callers need to tell apart is in {!failure}: Python's
    [OSError] family (the host is away, too slow, or sent something it must not)
    against what Python lets escape as an uncaught exception. *)

type json = Yojson.Safe.t

(** What went wrong with an exchange. *)
type failure =
  | Unreachable of string
      (** Python raises an [OSError] (including a timeout, a refused or reset
          connection, a frame over its bound): the callers report that the host
          is not responding. *)
  | Protocol of string
      (** Python raises something else ([EOFError] on a connection closed
          halfway, [ValueError] on a reply that is not a control frame carrying
          JSON): an uncaught exception, exit status 1. *)

val failure_message : failure -> string

(** A frame kind, as the clients use them. *)
type kind = Control | Data | Resize | End | Other of char

val kind_of_char : char -> kind
val kind_to_char : kind -> char

val max_payload : kind -> int
(** 8 MiB for terminal data, 256 KiB for the rest. *)

type t = { request : json -> (json, failure) result }
(** One request, one reply, in at most 5 seconds ([REQUEST_TIMEOUT]). Tests
    replace it with an in-memory host. *)

type session = {
  name : string;
  pid : int option;
  cwd : string option;
  attached : json option;
  created : json option;
}
(** A session of the host's [list] reply. Only [name] is always read; the other
    fields are what the commands that need them ask of {!require}. *)

val list_sessions : t -> (session list, failure) result
(** [{"op": "list"}]. The reply must be a list of objects with a string [name]
    ([Protocol] otherwise). *)

val require : 'a option -> field:string -> ('a, failure) result
(** A field Python indexes with [s["field"]]: missing is [Protocol] (a
    [KeyError]). *)

(** {1 The socket} *)

val connect_unix : socket:string -> t
(** The real host: a connection per request. A path that cannot be reached is
    {!Unreachable}. *)

val encode_request : json -> string
(** The frame of a control request: [frame(b"C", payload)] with [json.dumps]'s
    default separators. *)

val read_frame :
  Unix.file_descr -> deadline:float option -> (kind * string, failure) result
(** One frame, with at most [deadline] (monotonic seconds) to arrive. A frame
    over its bound is {!Unreachable}, a connection closed halfway {!Protocol}.
*)

val write_all : Unix.file_descr -> string -> (unit, failure) result
(** Every byte, or {!Unreachable} when the peer is gone. *)

val monotonic : unit -> float
