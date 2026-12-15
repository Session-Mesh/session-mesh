(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The steps of [server._listing] between the hook state and the
    conversation names: [_apply_opencode_routes] and
    [_apply_history_identity]. *)

type json = Yojson.Safe.t

type route = Client_opencode_route.route = { session : string; activity : [ `Idle | `Running | `Pending ] option }
(** A live route an OpenCode process reported: its conversation
    ([ses_[A-Za-z0-9]{1,96}]) and what it does. *)

val claude_profile : root:string -> int -> (string * string) option

val read_opencode_route : address:string -> pid:int -> process_start:string -> route option
(** [accountswitch.read_opencode_route(address, identity)]: [None] unless the
    socket and its folder belong to this user (the folder closed to others),
    the peer is process [pid] of this user, the process is the same
    incarnation after the read, and one line of at most 256 bytes, read
    within 0.5 s, is [{"session", "activity"}] and nothing else. *)

val apply_opencode_routes : ?read:(address:string -> pid:int -> process_start:string -> route option) -> json list -> json list
(** [_apply_opencode_routes] on Linux: for a switch-qualified mesh row whose
    agent is an OpenCode in the foreground with [MESH_OPENCODE_ROUTE_SOCKET]
    in its environment, the conversation is the route's ([opencode_route])
    or none; the route's activity sets the state and [switch_waiting_for]. *)

type newest_for = kind:string -> cwd:string -> since:float -> exclude:string list -> string option
(** [history.newest_for]: the one conversation of [kind] started in [cwd] at
    or after [since] that no live session holds. *)

val apply_history_identity : ?registry:Client_registry.t -> newest_for -> json list -> json list
(** [_apply_history_identity]: a Gemini, Antigravity or Copilot without a
    conversation, alone of its kind in its folder, takes the one the history
    names ([history_cwd]). *)
