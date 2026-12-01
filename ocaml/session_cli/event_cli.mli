(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The program [mesh-event] ([bin/mesh-event]): one agent hook in, one bounded
    event to [POST /api/event] of the local mesh, out.

    A hook must never become a dependency of the agent it observes: {!run}
    returns whatever happens (the caller exits 0), and says why on standard
    error only with [MESH_EVENT_DEBUG=1]. Claude, Codex and Copilot-style hooks
    print nothing; an Antigravity (agy) hook prints the JSON answer it waits for
    before anything is looked up. *)

val max_stdin : int
(** 1 MiB: what is read from standard input, and read no further. *)

val total_timeout : float
(** 1.9 seconds: the deadline of the whole run from its start, delivery
    included. *)

type env = {
  getenv : string -> string option;
  read_stdin : max:int -> string;
      (** At most [max] bytes (fewer at the end of the input). May raise. *)
  print : string -> unit;  (** Standard output, flushed, with its newline. *)
  eprint : string -> unit;
  now : unit -> float;  (** The wall clock, the [at] of the event. *)
  monotonic : unit -> float;
  post :
    timeout:float -> port:Mesh_paths.port -> token:string -> body:string -> unit;
      (** [POST /api/event] with [Authorization: MeshSession <token>]; the
          outcome is ignored, and a token that cannot be a header value sends
          nothing. At most [timeout] seconds. *)
}
(** The effects, so that a test runs the program on an in-memory mesh. *)

val decode_hook : string -> Yojson.Safe.t option
(** The hook text as Python's [json.loads] on bytes reads it: the encoding found
    as [json.detect_encoding] does (UTF-8 with or without a byte order mark,
    UTF-16, UTF-32); [None] when it is not one JSON value within the limits. *)

val run : env -> string list -> unit
(** [run env args] with the arguments after the program name. *)
