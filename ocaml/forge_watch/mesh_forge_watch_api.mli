(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** The forge watch wire answers that both mesh-web (which writes them) and
    the MCP [watch] tool (which reads them) rely on, in one place. *)

val valid_grant_id : string -> bool
(** A request or grant id: {!Mesh_mail_ids.Hex32}, 32 lowercase hex digits. *)

(** The refusals of [register] an agent can act on. *)
type refusal =
  | Invalid_request  (** not a supported pull or merge request URL *)
  | Forge_unconfigured  (** no credential for the forge host *)
  | Refused  (** refused by the owner, or the watch was stopped *)
  | Limit  (** too many requests waiting, or the watch limit *)

val refusal_status : refusal -> int
val refusal_code : refusal -> string
(** The [error] field of the refusal's JSON body. *)

val refusal_of : status:int -> code:string -> refusal option

val pending_status : int
(** 202: the owner has not decided. *)

val pending : string -> Yojson.Safe.t
(** [{"pending": {"id": <id>}}]. *)

val pending_id : Yojson.Safe.t -> string option
(** The id of a {!pending} body whose id is {!valid_grant_id}. *)

type account
val account : string -> account option
val account_name : account -> string
val account_field : account option -> (string * Yojson.Safe.t) list
val binding : request:string -> account option -> string
val selection : string -> (string * account option) option
val binding_limit : int
