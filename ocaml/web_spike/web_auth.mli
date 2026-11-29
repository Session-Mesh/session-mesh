(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Requests indexed by what they proved. A handler that needs the owner takes
    an [owner request]; the only ways to get one are {!as_owner}, which checks
    the credential, so an unauthenticated request cannot reach it. Same for
    [agent request] and {!as_agent}.

    Covered: the master token as [Bearer], the [mesh_auth] cookie bound to the
    cookie generation, and the MAC of a [MeshSession] token. Not covered by the
    spike: the session token's liveness check against the PTY host's list,
    [/view] capabilities, and a local reverse proxy's forwarded origin. *)

open Web_types

type unauthenticated
type owner
type agent
type 'auth request

val of_http : Http.Request.t -> unauthenticated request
val http : _ request -> Http.Request.t
val headers : _ request -> Http.Header.t

val as_owner :
  Master_token.t ->
  Cookie_generation.t ->
  unauthenticated request ->
  (owner request, [ `No_owner_credential ]) result
(** The cookie of this generation or the master Bearer token. A request that
    carries a [MeshSession] token is judged by that token alone and is never an
    owner request, whatever cookie it also carries ([auth_mw]). *)

val recheck_owner :
  Master_token.t ->
  Cookie_generation.t ->
  owner request ->
  (owner request, [ `Revoked ]) result
(** Checked again after an await, when the generation may have been raised: the
    [recheck] of [Term_session.admit]. Does not yield. *)

val as_agent :
  Master_token.t ->
  unauthenticated request ->
  (agent request, [ `No_session_credential ]) result

val agent_session : agent request -> Session_name.t

val same_origin : _ request -> bool
(** No [Origin], or exactly [http://<Host>] (case-insensitive). *)
