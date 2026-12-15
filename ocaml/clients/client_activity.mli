(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type idle_support = Unavailable | Unreliable | Observable

module type S = sig
  val idle_support : idle_support
  val idle_refusal : string option
  val resource_observable : bool
  val looks_idle : now:float -> status:string option -> updated:float option -> bool
  val looks_idle_json : wall:(unit -> float) -> Yojson.Safe.t -> bool G7b_error.r
end

val quiet_seconds : float
module Unsupported : S
module Pi : S
module Claude : S
module Codex : S
module Opencode : S
