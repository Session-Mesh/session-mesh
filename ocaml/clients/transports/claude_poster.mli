(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The Claude socket wake of the dispatcher ([claudewake.Poster] with its
    remembered lines, [wakestate.LineStore]): one fixed line per batch of
    messages on the messaging socket Mesh gave a Claude session, then the
    agent's look at its inbox confirms it.

    {b Ownership.} One value per process, held by {!Mail_wake}: the
    dispatcher's pass calls {!retain}, {!sweep}, {!target}, {!holds} and
    {!post}; the inbox route calls {!note_inbox_read}; the overview reads
    {!unconfirmed}. All run in the server's fibers on one domain; the file is
    written with blocking calls that never yield, so a record and its file
    never diverge between two fibers.

    {b The file.} [<directory>/wake-lines.json], written before a line is sent
    (atomically, 0600, fsync), in the bytes [json.dump] writes. A missing or
    damaged file in a private directory, or a directory that stops being
    private once a line was recorded, is never read as "no line was written":
    the incarnations alive then are in doubt until they are gone, and get
    neither a line nor a typed notice.

    {b Once a line was written} for a notification, the answer for it is never
    [None] (the only answer that lets the dispatcher type the notice): an Enter
    typed afterwards could answer the dialog Claude opened to hold the line. *)

type t

type wake = {
  path : string;  (** [target] of the incarnation's nonce *)
  turn : string option;  (** [event_state.current_type] *)
}
(** [wake_socket]: derived by the server from the live incarnation, never from
    a request. *)

type deps = {
  directory : string;  (** [CLAUDE_WAKE_DIR] *)
  confirm_seconds : float;  (** {!confirm_seconds} of the environment *)
  clock : unit -> float;  (** [time.time] *)
  send : path:string -> string -> bool;
      (** [_send]: [false] only when the connection failed (1 s), so that no
          line can have been written; a write or close that fails after it
          answers [true]. *)
}

val create : deps -> t
(** Reads the remembered lines of a previous run ([_load]), writing the doubt
    back when the file was missing or damaged. *)

val confirm_seconds : (string -> string option) -> float
(** [MESH_CLAUDE_WAKE_CONFIRM_SECONDS]: 1 to 300, default 20. *)

val wake_directory : pty_socket:string -> string
(** [claudewake.wake_directory(ptyhost.SOCK.parent / "claude-wake")]. *)

val wake_line : int -> string
(** The only text ever written on a socket: a fixed sentence and the count. *)

val target : t -> Yojson.Safe.t -> string option
(** The socket of the incarnation of this nonce when it is there to be used:
    a socket of this user, under Mesh's naming, in the private directory. *)

val retain : t -> (string * float) list -> unit
(** Forget the lines of incarnations the PTY host no longer lists. *)

val sweep : t -> Yojson.Safe.t list -> int
(** Remove the sockets of nonces no longer listed (each listed nonce, any JSON
    value): only Mesh's sockets of this user, 60 s old, at most every 30 s. *)

val unconfirmed : t -> (string * float) list
val holds : t -> name:string -> created:float -> notification_id:string -> bool
val note_inbox_read : t -> name:string -> created:float -> unit

type answer = Accepted | Refused of string

val post :
  t ->
  name:string ->
  created:Yojson.Safe.t ->
  notification_id:string ->
  count:int ->
  wake option ->
  answer option
(** [Poster.post]: [None] when no line was written for this batch (the caller
    may type the notice), else the dispatcher's answer ([not_confirmed],
    [not_idle], [unconfirmed], or accepted once the inbox was read). *)
