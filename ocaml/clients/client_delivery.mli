(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type json = Yojson.Safe.t
type environment = { home : string; cache_dir : string option; getenv : string -> string option }

type condition = { await : unit -> unit; broadcast : unit -> unit }
type runtime

val create_runtime :
  environment:environment ->
  host:(json -> (json, Pty_error.t) result) ->
  now:(unit -> float) ->
  still_idle:(name:string -> generation:int option -> bool) ->
  condition:condition ->
  changed:(unit -> unit) ->
  claude:Claude_poster.t ->
  codex:Codex_wake.t ->
  unit -> runtime
val environment : runtime -> environment
val now : runtime -> float
val send_host : runtime -> json -> (json, Pty_error.t) result
val trigger : runtime -> unit

type outcome = {
  delivery : Mesh_agent_wake.reply Client_signal.delivery;
  definite_refusal : bool;
}

type target_facts = {
  identity : Mesh_mail_ids.Identity.t;
  host : json;
  idle_since : float option;
  idle_generation : int option;
  turn : string option;
}
type observation = { listed : json list; live : Mesh_mail_ids.Identity.t list }
type readiness = Ready | Waiting | Unsupported
type enrichment = { readiness : readiness; extras : (string * json) list }

type stream_item = Mesh_pi_wake.item =
  | Notice of { notification_id : Mesh_mail_ids.Hex32.t; count : int }
  | Close
type stream = { take : unit -> stream_item option; disconnect : unit -> unit }
type stream_refusal = Closing | Already_connected | Stream_unsupported

module type S = sig
  type t
  val create : runtime -> t
  val policy : Client_signal.policy
  val send : t -> Mesh_agent_wake.request -> outcome
  val observe : t -> observation -> unit
  val target : t -> target_facts -> enrichment
  val unconfirmed : t -> (string * float) list
  val note_inbox_read : t -> name:string -> created:float -> unit
  val sweep : t -> unit
  val next_expiry : t -> float option
  val close : t -> unit
  val connect : t -> Mesh_mail_ids.Identity.t -> (stream, stream_refusal) result
  val acknowledge : t -> Mesh_mail_ids.Identity.t -> Mesh_mail_ids.Hex32.t -> bool
end

module Pi : S
module Claude : S
module Codex : S
module Terminal : S
module Unsupported : S

module Pi_stream : sig
  type connection
  type item = Mesh_pi_wake.item =
    | Notice of { notification_id : Mesh_mail_ids.Hex32.t; count : int }
    | Close
  type refusal = Closing | Already_connected
  val connect : runtime -> Mesh_mail_ids.Identity.t -> (connection, refusal) result
  val disconnect : runtime -> connection -> unit
  val take : connection -> item option
  val acknowledge : runtime -> Mesh_mail_ids.Identity.t -> Mesh_mail_ids.Hex32.t -> bool
  val sweep : runtime -> unit
  val next_expiry : runtime -> float option
  val await : runtime -> unit
  val close : runtime -> unit
end
