(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

val route :
  host:(Yojson.Safe.t -> Host_request.outcome) ->
  Mesh_mail_ids.Identity.t Mesh_connector_host.Session_info.t ->
  Route_handler.native
(** Owner-browser route resolving the exact live session before and after the
    host gathers connector contributions. *)
