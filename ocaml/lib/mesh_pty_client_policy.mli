(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module type DRIVER = sig
  val kernel_names : string list
  val argv_matches : string list -> bool
  val stop_requires_identity : bool
  val idle_input : bool
end

type t = {
  known : string -> bool;
  matches : requested:string -> comm:string -> argv:(unit -> string list option) -> bool;
  stop_requires_identity : string -> bool;
  idle_input : string -> bool;
}
(** Trusted startup policy only. The host retains all process-table,
    foreground-group, incarnation, input and stop/start authority checks.
    Argument lookup is lazy and supplied by the host. *)
