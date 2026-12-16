(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The real effects of the state hub ({!Front_state.effects}) for the front.

    - [host]: [server.host] on the PTY host's socket ({!Host_request}).
    - [read_host]: the host's list; the host's identity is not read yet
      ([ptyhost.host_identity] by [SO_PEERCRED]): always [None].
    - [pi_foreground]: [_foreground_pi_report] on [/proc] on Linux and on the
      native process table on macOS ({!Mesh_agent_session}).
    - [claim_conversation]: not recorded; the identity registry
      ([respawn.claim_identity]) is still [server.py]'s.
    - [wake_trigger]: nothing; the wake dispatcher is still [server.py]'s.
    - [https]: {!Front_state.Https.stub}. *)

val real :
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  clock:_ Eio.Time.clock ->
  pty_socket:string ->
  Front_state.effects

val random_bytes : int -> string
(** The same operating-system randomness used by the hub. *)

module For_testing : sig
  val pi_foreground_macos :
    platform:Mesh_pty_processes.platform ->
    leader:int -> reported:int -> (int * float) option
end
