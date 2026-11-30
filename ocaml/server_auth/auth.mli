(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Requests indexed by what they proved, the owner-authority signature, the
    admission that ports [auth_mw], and the auth class of a route.

    The index types have no values and ['p request] has no constructor outside
    this module. An [owner request] exists only because {!Admit.decide} found an
    owner credential. An [agent request] exists only because it checked a
    session token's MAC and the session's liveness. A [browser_owner request]
    exists only because {!guard} found an owner browser session on a request
    with no [Authorization] header. A handler typed [owner request -> _] cannot
    receive an unauthenticated request: that is a type error. *)

type unauthenticated
type owner
type browser_owner
type agent
type 'p request

(** How the owner was proved. *)
type owner_evidence =
  | Browser_session of { authorization_header : bool }
      (** A browser login (today the [mesh_auth] cookie of the current
          generation), and whether the request also carried an [Authorization]
          header. *)
  | Machine_bearer
      (** A machine credential of the local owner (today
          [Authorization: Bearer <master token>]), for the command-line tools.
      *)

(** What the front server needs from whatever proves the owner. Today it is
    {!Legacy_owner} (master token and cookie generation); an identity provider
    (passkey login) implements the same signature later, so the swap touches no
    route and no handler. *)
module type OWNER_AUTHORITY = sig
  type t

  val prove : t -> Request_view.t -> owner_evidence option
  (** {pre} called only for a request that carries no session token.
      {post} [Some] when the request proves the owner now: browser evidence
      first, then a machine credential, as [authed]. Constant-time over the
      secrets. [None] otherwise.
      {violators} none: any input is a request to judge. *)

  type sign_in_proof
  (** What a browser presents to sign in: today the master token typed into
      [/login]; for a passkey provider, the result of a verified assertion. *)

  val sign_in :
    t ->
    scheme:Request_view.scheme ->
    sign_in_proof ->
    (string list, [ `Refused ]) result
  (** {post} [Ok] with the [Set-Cookie] values of a new browser login (one
      today; a provider may set a session and a CSRF cookie), [Secure]
      when the browser-facing scheme is [Https]; [Error `Refused] when the
      proof does not prove the owner (the caller then waits a second and
      answers as [/login] does). *)

  val sign_out_cookies : string list
  (** The [Set-Cookie] values that clear this device's login ([api_logout]). *)

  val revoke_browser_sessions :
    t -> (unit, [ `Revocation_failed of string ]) result
  (** "Log out all devices": every browser login proved so far stops proving the
      owner, at once and before this returns. Machine credentials and session
      tokens are untouched. *)
end

val view : _ request -> Request_view.t
val owner_evidence : owner request -> owner_evidence

val agent_session : agent request -> Session_token.live
(** The session the token speaks for, checked against the PTY host's list. *)

val forget : _ request -> unauthenticated request
(** Dropping a proof is always safe: a public handler may receive any request.
*)

(** What {!Admit.decide} admitted, before routing. *)
type admitted =
  | Open of unauthenticated request
      (** A path [auth_mw] lets through without a credential: the exact public
          paths and the [/view/], [/viewlib/] prefixes. *)
  | Owner_request of owner request
  | Agent_request of agent request

type config = {
  session_key : Master_token.t;  (** Signs and checks session tokens. *)
  proxy_trust : Origin.proxy_trust;
}

val public_paths : string list
(** [PUBLIC] in [server.py]: exact decoded paths, no prefix. *)

val session_token_routes : (Http_method.t * string) list
(** [sessionauth.ROUTES]: the only routes a session token may call. *)

val session_token_only_routes : (Http_method.t * string) list
(** [sessionauth.TOKEN_ONLY_ROUTES]: refused to every other credential. *)

module Admit (O : OWNER_AUTHORITY) : sig
  val decide :
    config ->
    O.t ->
    list_sessions:
      (unit ->
      ( Session_token.Listed_session.t list,
        [ `Unavailable | `Refused of string | `Failed ] )
      result) ->
    Request_view.t ->
    (admitted, Refusal.t) result
  (** [auth_mw], in its order:
      + an exact public path or a signed-link prefix: [Open], no further check
        (not even the Origin check);
      + an [Authorization] value starting with [MeshSession ]: judged by the
        token alone. Refused 401 unless the route (HEAD read as GET) is in
        {!session_token_routes}, the MAC verifies and [list_sessions] shows the
        session alive. When the list cannot be read: 503; when the PTY host
        refuses it with a text ([`Refused]): 400 with that text, as
        [server.host] raises; when the reply makes [sessionauth] raise
        ([`Failed]): 500;
      + a route in {!session_token_only_routes}: 401, whatever else the request
        carries;
      + [O.prove]; without an owner: 401 for a path starting with [/api] or
        [/ws], else 302 to [/login];
      + then, for every admitted request whose method is not GET (HEAD
        included), 403 unless {!Origin.same_origin}.

      Stricter than Python: two [Authorization] headers are refused as no
      credential (401 or 302), where aiohttp reads the first. *)
end

(** The auth class of a route, indexed by what its handler receives. *)
type 'a auth_class =
  | Public : unauthenticated request auth_class
      (** No credential: the sign-in page, the manifest, public files. *)
  | Signed_link : unauthenticated request auth_class
      (** No mesh credential: the handler checks the link's own signature
          ([/view]) or serves nothing secret ([/viewlib]). *)
  | Session_token_only : agent request auth_class
      (** A session token and nothing else. *)
  | Owner_or_session_token :
      [ `Owner of owner request | `Agent of agent request ] auth_class
      (** [POST /api/open], [POST /api/stat]. *)
  | Owner : owner request auth_class
      (** The owner, by browser or machine credential. *)
  | Owner_browser : browser_owner request auth_class
      (** The owner's browser only: browser evidence and no [Authorization]
          header at all ([_require_owner_cookie] at the top of the handler). *)

type packed_class = Class : 'a auth_class -> packed_class

val class_name : _ auth_class -> string

val same_class : 'a auth_class -> 'b auth_class -> ('a, 'b) Type.eq option
(** {post} [Some Equal] exactly when both are the same constructor ([Public]
    and [Signed_link] share a type but are different classes). *)

val guard : 'a auth_class -> admitted -> ('a, Refusal.t) result
(** {post} the request typed for the route's class, or 401 when what was
    admitted does not prove what the class needs. A class weaker than the
    proof gets the proof dropped. Fail closed: an [Open] request on an owner
    route (a registry/admission disagreement) is refused, never served. *)
