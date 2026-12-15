(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** A resume runtime can be prepared before a profile transfer and used after
    its transcript is copied. Its private value never crosses a JSON boundary. *)
module type S = sig
  type prepared
  val prepare : Client_preparation.runtime -> (string * string) list -> prepared G7b_error.r
  val command : Client_preparation.runtime -> prepared -> command:string ->
    session_dir:string option -> string G7b_error.r
end

module Pi : S
module Unsupported : S
