(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The web server's side of the PTY host protocol (attach and relay only), over
    any frame transport: the Unix socket of [mesh-ptyhost], or an in-memory test
    double. *)

open Web_types

module type TRANSPORT = sig
  type conn

  val connect : sw:Eio.Switch.t -> (conn, [ `Host_unreachable ]) result

  val send : conn -> Mesh_wire.frame -> (unit, [ `Closed ]) result
  (** Returns when the frame has been handed to the host; blocks while the host
      does not read (backpressure). *)

  val recv : conn -> (Mesh_wire.frame, [ `Closed ]) result

  val close : conn -> unit
  (** Idempotent. *)
end

type attach_error =
  [ `Host_unreachable | `Refused | `Timeout | `Malformed_reply ]

(** What the host says on an attached connection, decoded once. Frames the relay
    does not use are [Ignored], never passed on raw. *)
type event = Output of string | Exited | Gone | Ignored

module type CLIENT = sig
  type attached

  val attach :
    sw:Eio.Switch.t ->
    timeout:Eio.Time.Timeout.t ->
    Session_name.t ->
    Geometry.t ->
    (attached, attach_error) result
  (** One [C attach] request and its reply ([ok] true and no [outcome]) within
      [timeout]; on any other result the connection is closed. *)

  val next : attached -> event
  val input : attached -> string -> (unit, [ `Gone ]) result

  val detach : attached -> unit
  (** Idempotent. *)
end

module Make (T : TRANSPORT) : CLIENT

val unix_transport :
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  Socket_path.t ->
  (module TRANSPORT)
