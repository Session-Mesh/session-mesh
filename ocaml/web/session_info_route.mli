(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type session = private {
  name : Mesh_mail_ids.Name.t;
  created : Mesh_mail_ids.Stamp.t;
  agent : string option;
  mail_identity : Mesh_mail_ids.Identity.t option;
}
(** The live PTY incarnation. A provider with an agent-mail eligibility
    requirement can use [mail_identity] from that same host snapshot. *)

val route :
  host:(Yojson.Safe.t -> Host_request.outcome) ->
  session Mesh_connector_host.Session_info.t ->
  Route_handler.native
(** Owner-browser route resolving the exact live session before and after the
    host gathers connector contributions. *)
