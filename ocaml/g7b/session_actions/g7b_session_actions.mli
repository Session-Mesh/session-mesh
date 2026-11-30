(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The execution boundary of an approved session action (server.py
    [_run_session_action_once]): the request crosses [begin_execution] once,
    and every failure of the action (a refusal, an undone or unconfirmed
    account switch, a fence that needs inspection) becomes the request's
    durable outcome, with what the operator must do. A cancellation leaves
    the request [executing]: the next process reports it uncertain and never
    runs the action again. *)

type json = Yojson.Safe.t

(** The request [begin_execution] moved to [executing]: what the action
    runs on, built only by [begin_execution]. *)
module Executing : sig
  type t = private json
end

type finish = Failed of { error : string; detail : json option } | Done of json

module type ENV = sig
  include G7b_host.HOST

  val begin_execution : string -> Executing.t option G7b_error.r
  val status : string -> json G7b_error.r
  val finish : string -> finish -> json G7b_error.r
  val new_nonce : unit -> string

  val execute : Executing.t -> create_nonce:string option -> json G7b_error.r
  (** [_execute_session_action] (create, restart, settings, account switch). *)

  val flow_record : json -> unit G7b_error.r
  val log : string -> unit
end

val carry_retryable : string list
val carry_needs_operator : string list

val switch_undone_text : from_account:string -> G7b_error.t -> string
(** [_switch_undone_text] of an [AccountSwitchUndone]. *)

val model_argv : string list -> string option -> string list
(** [_model_argv]. *)

val valid_listing : json -> bool
(** [_valid_ptyhost_list]. *)

module Make (E : ENV) : sig
  val run_once : string -> json G7b_error.r
end

(**/**)

val executing_of_json : json -> Executing.t
(** For the store's implementation only ([begin_execution]). *)
