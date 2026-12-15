(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module type S = sig
  type prepared
  val prepare : Client_preparation.runtime -> (string * string) list -> prepared G7b_error.r
  val command : Client_preparation.runtime -> prepared -> command:string ->
    session_dir:string option -> string G7b_error.r
end

module Unsupported : S = struct
  type prepared = unit
  let refused () = Error (G7b_error.unavailable "Prepared resume runtime unsupported")
  let prepare _ _ = refused ()
  let command _ () ~command:_ ~session_dir:_ = refused ()
end

module Pi : S = struct
  type prepared = Lh_pi.runtime
  let prepare (runtime : Client_preparation.runtime) environ =
    Client_preparation.of_lh (Lh_pi.pi_runtime runtime.helpers (Lh_types.Env.of_list environ))
  let command (runtime : Client_preparation.runtime) prepared ~command ~session_dir =
    match runtime.resource "pi-extension" with
    | None -> Error (G7b_error.Crash "Missing client extension")
    | Some extension ->
        Launch_effects.pi_command ~extension
          ~selected_transcript:(Restore_launch.selected_pi_transcript
            ~environ:(Lh_types.Env.to_list runtime.helpers.process_env) ~home:runtime.home)
          ~runtime:prepared ~session_dir command
end
