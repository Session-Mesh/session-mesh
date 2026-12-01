(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The program [mesh-attach] ([bin/mesh-attach]): use a mesh terminal from any
    local terminal. It lists the sessions of the PTY host ([-l]), attaches this
    terminal to one ([NAME]), or creates one in the current directory and
    attaches ([no argument]).

    The order of its checks is the script's: [-h] first, then the PTY host's
    list (status 1 when it does not answer), then [-l], then the check that both
    standard streams are a terminal, then the session asked for (not listed, or
    the one this process already runs in: status 1), or a new one under a free
    name. *)

(** How an attempt to attach a terminal ended. *)
type attached =
  | Attached of Attach_session.outcome
  | Attach_failed of Pty_host.failure

type env = {
  host : Pty_host.t;
  getenv : string -> string option;
  pid : int;
  parent : int -> int option;
  hint : Attach_text.start_hint;
  home : string;
  cwd : unit -> string;
  both_terminals : unit -> bool;
  organize : unit -> Organize_core.data;
  read_token : unit -> (string, string) result;
  fresh_nonce : unit -> (Session_credentials.nonce, string) result;
  attach : name:string -> attached;
      (** Attach this terminal to a session of the host and relay until it ends.
      *)
  out : string -> unit;  (** A line on standard output. *)
  err : string -> unit;  (** A line on standard error, without its newline. *)
}
(** The effects. *)

val run : env -> string list -> int
(** The exit status. *)

val new_session_request :
  name:string ->
  cwd:string ->
  token:(string * Session_credentials.nonce) option ->
  Yojson.Safe.t
(** The [new] request: the session's name and, when the master token was
    readable, its own token and nonce; without them the session simply has no
    session token. *)
