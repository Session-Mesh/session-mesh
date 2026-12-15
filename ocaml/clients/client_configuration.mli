(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

val presets : string list
(** Registered preset order, shared by launch configuration and its view. *)
include module type of Launch_settings.With_catalogue (struct let presets = [] end)
