(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type json = Yojson.Safe.t
module type S = sig
  val process_environment : json -> selected:string list -> (json * json) option
  val peer_matches : identity:json -> observed:json -> shell_pid:json -> env:json -> unset:json list -> bool
end
module Make (Proc : Account_context.PROC) : S
include S
