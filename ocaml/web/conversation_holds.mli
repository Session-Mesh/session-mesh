(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The conversations the server holds for a moment because the agent just
    started may not show in any listing yet: those a restore started
    ([recent_conversations] and [remember_conversations], kept
    {!recent_seconds}), and those a History resume is starting or has just
    started ([HIST_RESUMING]). A restore and a resume share the first set, and
    the listing reads both. *)

type t

val recent_seconds : float
(** [RECENT_CONVERSATION_SECONDS]: 120. *)

val create : now:(unit -> float) -> t
(** [now] is [time.monotonic]. *)

val remember : t -> string list -> unit
(** [remember_conversations]. *)

val recent : t -> string list
(** [recent_conversations]: the ids remembered less than {!recent_seconds}
    ago; the older ones are forgotten. *)

val begin_resume : t -> agent:string -> sid:string -> bool
(** [HIST_RESUMING]: [false] when (agent, sid) is already held (a resume is in
    progress); else it is held and [true]. Check and hold are one step, where
    [server.py] awaits between them. *)

val end_resume : t -> agent:string -> sid:string -> unit
(** [HIST_RESUMING.discard]. *)

val resuming : t -> string list
(** [resuming_conversations()]: the ids held by a resume. *)
