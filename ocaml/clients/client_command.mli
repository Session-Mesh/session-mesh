(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** A direct executable and its arguments, never a shell command string.
    This type is open to new clients rather than limited to builtin presets. *)
type t
val of_argv : string list -> t option
val argv : t -> string list
