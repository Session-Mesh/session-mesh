(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type unsupported = Unsupported_executable_inspection
type resolution = { executable : string option; major_decimal : string option }
type operations = {
  resolved : environ:(string * string) list -> (resolution, unsupported) result;
  version : executable:string -> environ:(string * string) list -> (string option, unsupported) result;
}
module type S = sig
  val create : Client_preparation.runtime -> operations
end
module Opencode : S
module Unsupported : S
