(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module type S = Mesh_pty_support.Mesh_pty_client_policy.DRIVER
module Make (Name : sig val name : string end) : S
