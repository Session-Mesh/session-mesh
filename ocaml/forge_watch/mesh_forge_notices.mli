(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

val occurrences : Mesh_forge_reads.snapshot -> Mesh_watch_store.occurrence list
(** Convert trusted request links and typed events into a notification. No
    upstream comment body, header or arbitrary response string is included. *)
