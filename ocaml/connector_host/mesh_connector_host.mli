(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Host-side broker for connector reads. This module is private to the host.
    The host authenticates the operator before modifying policy and derives the
    binding from trusted configuration and the authenticated caller. *)

module Policy = Mesh_connector_registry
module Process : module type of Connector_process
module Session_info : module type of Connector_session_info

type t
type error = Policy of Policy.error | Read_only | Execution_failed
type executor = Yojson.Safe.t -> (Yojson.Safe.t, unit) result

val create : unit -> t
val register : t -> Policy.manifest -> (unit, error) result

val activate : t -> Policy.runtime -> (unit, error) result
(** [runtime] is the verified runtime handshake. *)

val deactivate : t -> digest:string -> (unit, error) result

val grant_read :
  t -> digest:string -> action:string -> Policy.binding -> executor -> (unit, error) result
(** The host provides an executor scoped to this grant. It retains credentials
    and resolves them only when called. The executor must validate its input
    and enforce endpoint, method and credential scope. *)

val revoke : t -> digest:string -> action:string -> Policy.binding -> (unit, error) result

val read :
  t ->
  digest:string ->
  action:string ->
  Policy.binding ->
  Yojson.Safe.t ->
  (Yojson.Safe.t, error) result
(** Admits a read under the current grant and checks the same grant after I/O.
    Revocation cannot recall already admitted I/O. It prevents admission and
    prevents releasing pending results when it wins the final grant check. *)

type installation

val install_local :
  t -> path:string -> sha256:string -> digest:string -> Yojson.Safe.t ->
  (installation, error) result
(** Register an operator-approved local installation. Its digest is SHA-256 of
    the compact JSON array [ "mesh-connector-local-v1", sha256, manifest ].
    This binds the manifest to one verified executable. *)

val installation_digest : installation -> string

val activate_local :
  t -> clock:_ Eio.Time.clock -> manager:_ Eio.Process.mgr -> timeout:float ->
  installation -> (unit, error) result
(** Activate the installed executable after querying its protocol and manifest fields. *)
