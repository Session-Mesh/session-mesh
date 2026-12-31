(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Admission in the front, before anything reaches [server.py]: [auth_mw]
    ({!Auth.Admit} with {!Legacy_owner}), then the route table
    ({!Route_registry}) and the guard of the route's class ({!Dispatch}), every
    route bound to the proxy but the front's own and the native ones
    ({!Route_handler}).

    A native route ({!Route_handler}) never reaches [server.py]: the front's
    admission and its class's guard are the only checks before its handler.
    [server.py] still runs [auth_mw] on what the front forwards: the check is
    made twice, and the backend never relies on the front's. It learns nothing
    from the front but the request itself, on a socket only this user can open;
    no field says "admitted". What the front forwards carries no credential the
    two could read differently: {!Request_view} refuses a repeated [Host], and
    the admission treats a repeated [Authorization], [Origin],
    [X-Forwarded-Host] or [X-Forwarded-Proto] as a failed check (where aiohttp
    reads the first), so a request the front admits has one reading. *)

type t

val create :
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  clock:_ Eio.Time.clock ->
  static:Static_policy.root ->
  native:Route_handler.native list ->
  Front_env.t ->
  (t, string) result
(** [native]: the routes the front answers itself ({!Route_handler}); every
    other registry route is forwarded, but the front's own ([/ws/{name}],
    [/static], the public files, [/api/logout-all]). [/api/logout-all] is the
    front's own ({!Forward_then_revoke_sockets}) only while it is not declared
    native ({!Signin_routes}). Any other route declared native twice, or both
    native and one of the front's own, is an [Error]: the table binds each
    route exactly once ({!Dispatch.table}).
    Reads the master token ([<conf dir>/token], as [load_token] checks it) and
    opens the cookie generation ([<conf dir>/cookie-generation]). [server.py]
    creates the token: the front starts after it.
    {violators} a missing, unreadable, empty or short token.
    {violates} [Error] with the reason. *)

val read_token : string -> (Master_token.t, string) result
(** The master token file, as [load_token] checks it ({!create} reads
    [<conf dir>/token] with it); [Error] with the reason. *)

type pass
(** A request the front admitted for the route it matches. Built only by
    {!admit}; {!Reverse_proxy.forward} takes one, so an unadmitted request
    cannot be forwarded. *)

val peer : pass -> Front_peer.t

val owner : pass -> Auth.owner Auth.request option
(** The owner's proof when [auth_mw] proved the owner (cookie or master token),
    whatever the route's class; [None] for a session token or a request without
    a credential. *)

val promote : Auth.owner Auth.request -> Ws_http.Connection.t -> unit
(** {!Ws_http.Connection.promote}: the connection carried a request that proved
    the owner, so it may hold one of the places reserved to promoted
    connections. Only the owner's proof promotes: a session token or no
    credential does not. *)

(** What the front does with an admitted request, chosen by its route. *)
type action =
  | Forward  (** every route not migrated yet *)
  | Forward_then_revoke_sockets
      (** [POST /api/logout-all]: forwarded; once [server.py] answers 2xx, the
          front's terminal sockets are closed with 1008, as [api_logout_all]
          closes its own *)
  | Control of Auth.owner Auth.request
  | Terminal of Auth.owner Auth.request
      (** [GET /ws/{name}]: served by the front ({!Front_terminal}) *)
  | Static of string
      (** [/static] and the public files under it: served by the front
          ({!Static_files}); the decoded path *)
  | Native of Route_handler.t
      (** a route given to {!create} as native: its handler, applied to the
          proof the route's class required *)

(** Where each registry route goes, for the structural tests. *)
type disposition =
  | Forwarded
  | Forwarded_then_revoke_sockets
  | Control_socket
  | Terminal_socket
  | Static_file
  | Native_route

val dispositions :
  native:Route_handler.native list ->
  ((string * disposition) list, string) result
(** {post} [Ok] with one entry per binding of the table {!create} builds with
    the same [native] routes ({!Route.id}, disposition); [Error] when that
    table could not be built. *)

val action : pass -> action

(** The re-check of [ws_term] after the 101, as {!Term_session.ADMISSION}. *)
module Owner_admission : sig
  type nonrec credential = { auth : t; request : Auth.owner Auth.request }

  type proof
  (** Built only by {!recheck}. *)

  val recheck : credential -> (proof, [ `Revoked ]) result
  (** [authed(request)] again on the same request, against the cookie generation
      on disk now. Does not yield. *)
end

val proxy_trust : t -> Origin.proxy_trust

type generation_mark
(** The cookie generation on disk at one moment, or that it could not be read.
    Compared only: a change means [api_logout_all] ran (the only writer of the
    file once [server.py] listens behind the front), or that the file became
    unreadable, when no cookie proves the owner any more. *)

val generation_mark : t -> generation_mark
(** One [stat], and a read when the file changed. *)

val current_generation : t -> Mesh_generation.t option
(** The same cached generation used by admission, for dictation's principal. *)

val same_generation : generation_mark -> generation_mark -> bool
(** The same generation, or both unreadable: a change is a generation that
    moved, or a file that became readable or unreadable. *)

type refused
(** A refusal and the path it answers, for the policy of a [/static/] path. *)

val refused_with : refused -> Refusal.t

val admit : t -> peer:Front_peer.t -> Http.Request.t -> (pass, refused) result
(** {post} [Ok] when [auth_mw] admits the request and the route it matches
    accepts what it proved; otherwise the refusal [server.py] answers: 400 for
    a target or method this library does not parse (stricter than aiohttp:
    the absolute form, raw bytes outside visible ASCII, a malformed escape),
    or for HTTP/1.0 without [Host]; 401 or 302 without a credential; 403 for a
    foreign origin; 404 or 405 for no route; 503 when the PTY host's list,
    needed for a session token, cannot be read (its own timeout: 5 s, as
    [ptyhost.REQUEST_TIMEOUT]). *)

val refusal : refused -> Ws_http.response_action
(** The response of {!Refusal.to_response}, but the 503's text, which is
    [server.py]'s for an unreachable PTY host, and with the
    [Content-Security-Policy] of {!Static_policy.for_path} under [/static/], as
    [static_page_policy] adds it to every response. *)
