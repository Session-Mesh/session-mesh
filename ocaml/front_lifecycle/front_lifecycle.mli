(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The lifecycle routes of server.py ([ocaml/g7b]) instantiated with the
    front's real effects:

    - the PTY host: {!Pty_client} on the host's Unix socket, its transport
      failures read as [ptyhost.request]'s ({!host_transport});
    - the files of [MESH_CONF_DIR] ({!Lifecycle_stores}), read and written
      from a system thread as server.py's [asyncio.to_thread];
    - the application's locks: [app["organisation_lock"]] and
      [app["restore_lock"]], one {!Eio.Mutex.t} each, held by {!t}.

    One {!t} per server: the locks serialise the requests of all the routes
    built on it.

    Bound: [POST /api/organize], [GET /api/restore/rebind]; [POST /api/kill/{name}] and
    [POST /api/restore/discard] on the listing producer's hub ({!Lifecycle_ends}). The other routes
    of the group stay forwarded (ocaml/README.md, "Lifecycle routes on the front"): each needs
    an effect that has no native implementation yet. *)

type json = Yojson.Safe.t
type t

val create :
  clock:_ Eio.Time.clock ->
  pty:(module Pty_client.TRANSPORT) ->
  conf_dir:Lifecycle_stores.conf_dir ->
  t
(** Nothing read or written. The locks are the process's ({!App_locks}),
    shared with the native listing producer. *)

val host : t -> (module G7b_host.HOST)
(** [host()]: the PTY host of {!create}. *)

val conf_dir : t -> Lifecycle_stores.conf_dir

val host_transport :
  clock:_ Eio.Time.clock -> (module Pty_client.TRANSPORT) -> (module G7b_host.TRANSPORT)
(** [ptyhost.request] for {!G7b_host.Make}: [Not_sent] ([NotSent]) and
    [Bad_reply] ([ValueError]) kept apart, a closed connection or a timeout
    [Unreachable]. A cancellation is not caught: it ends the request as
    asyncio's does. *)

val organize : t -> body:string -> G7b_body.reply G7b_error.r
(** [api_organize]: under the organisation lock, the host's list, then
    [organize.apply] (with its conversation-name record of a rename) and, for
    a folder rename, [respawn.rename_folder] with the rollback of the
    organisation when the snapshot cannot be written. [body] is the request
    body as read, at most {!G7b_body.body_max} + 1 bytes. *)

val live_of : json -> Organize_core.live G7b_error.r
(** [{s["name"]: s["created"] for s in sessions}] of a host list: a [Crash] for a
    row of another shape. *)

val organize_apply : t -> json -> json -> json G7b_error.r
(** [organize.apply(op, live)] (with its conversation-name record of a rename),
    in a system thread, no lock taken: a [ValueError] is a 400, a failed write
    an [Os_error]. *)

type owner_browser = Mesh_server_auth.Auth.browser_owner Mesh_server_auth.Auth.request
(** The proof of an [Auth.Owner_browser] route. *)

val restore_rebind_offers : t -> owner_browser -> G7b_body.reply G7b_error.r
(** [api_restore_rebind_offers]: under the organisation lock,
    [respawn.legacy_rebind_offers] (the lost entries of a legacy account
    whose directory exists), [Cache-Control: no-store]. The proof that the
    caller is the owner's browser ([_require_owner_cookie]) is built only by
    the route's guard ([Auth.Owner_browser]). *)
