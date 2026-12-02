(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Group G2 of the route port, answered by the front: the whiteboard reads and
    the demo scene routes of [server.py] (the handlers between [_demo_scene_get]
    and [api_board_self_restore]).

    Native:
    - the whiteboard reads, for the session's own board ([@self], agent class)
      and for a named one (owner class): the board, its revisions, one revision,
      a diff, the latest change;
    - every demo scene route but the two [open] ones: the single scene, its
      revisions, the catalog of named demos, a selected demo, their writes and
      restores, and the two frame pages ([/demo-scene/...]).

    Bound only on the state hub ({!write_routes}, {!Open_routes.writes}), which owns
    the signal registry and the open queue the listing on that hub serves to the
    pages; forwarded to [server.py] otherwise (its memory is where its
    [/api/sessions] reads them, and answered here the write would succeed and no
    page would hear of it):
    - [PUT /api/board/@self], [PUT /api/board/{name}] and the two board
      [revision/restore] routes: after the write they publish a [board.updated]
      reference and, for an agent, queue a refresh ([_publish_board_update]);
    - [POST /api/demo-scene/@self/open-named]: it queues an entry in that queue.
    [POST /api/board/@self/open], [/refresh] and [/api/demo-scene/@self/open]
    are {!Open_routes.routes}.

    {b One owner per state.} The board store is the [mesh-history --board-store]
    protocol run in this process ({!Board_protocol.handle_file}, the code the
    program runs) on [<conf dir>/board.json], under the store's own lock, which
    [server.py]'s helper also takes. The demo store is
    [<conf dir>/demo-scenes.json] and [demo-catalogs.json] under the [flock] of
    [demo-scenes.json.lock] ({!Demo_file_backend}), the lock [demo_scene.py]
    takes: while [server.py] still writes them (the rollback of a route to
    [Forward]), both processes serialise on the same lock and read each other's
    files.

    {b Order of checks.} Each handler makes [server.py]'s checks in its order:
    the query and path checks, the body, the first session list, the store, the
    second list. A handler typed for one class cannot be declared for a route of
    another ({!Route_handler}). *)

type json = Yojson.Safe.t

type backends = {
  host : json -> Host_request.outcome;
      (** One PTY host request ([server.host]); these routes send only
          [{"op": "list"}]. *)
  board : string -> string option;
      (** One frame of the board-store protocol and its reply; [None] when the
          store could not run it ([fsutil.native_frame] failed). *)
  demo : Demo_file_backend.t;
  assets : Demo_render.Assets.t option;
      (** The viewer the frames embed; [None] when [static/] does not hold it
          (the frames then answer 500). *)
  new_id : unit -> Demo_state.Demo_id.t;
  blocking : 'a. (unit -> 'a) -> 'a;
      (** Runs a call that may wait on a file lock ([asyncio.to_thread]). *)
}

val routes : backends -> Route_handler.native list
(** The native routes, in registry order. *)

(** What a whiteboard write or a named demo open tells the pages. *)
type hub = {
  board_updated :
    name:Board_ids.Name.t -> version:json -> identity:float -> agent:bool -> bool;
      (** [_publish_board_update]: the content-free [board.updated] reference
          on the signal registry and, for an agent's write ([agent]), a
          refresh in the open queue. [identity]: the [created] of the second
          session list. *)
  demo_open : session:Board_ids.Name.t -> identity:float -> demo_id:string -> unit;
      (** [record_demo_scene_open(name, created, demo_id)] *)
}

val write_routes : backends -> hub -> Route_handler.native list
(** [PUT /api/board/@self], [PUT /api/board/{name}], the two board
    [revision/restore] routes and [POST /api/demo-scene/@self/open-named]:
    the writes whose effect on the pages goes through [hub]. Bound only where
    the hub is the one owner of the signal registry and the open queue. *)

val real_backends :
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  clock:_ Eio.Time.clock ->
  conf_dir:string ->
  static_dir:string ->
  pty_socket:string ->
  (backends, string) result
(** The stores of [conf_dir], the viewer assets of [static_dir] ([None], said
    once on standard error, when they cannot be read or embedded), the PTY host
    at [pty_socket], ids from the system's random source, blocking calls on a
    system thread. *)

(** {1 For the tests} *)

val python_int : string -> int option
(** Python's [int(str)] for ASCII text: surrounding blanks, a sign, digits with
    single underscores between them. A value beyond OCaml's integers is clamped
    to [max_int] or [min_int]: no stored revision is that large, so the lookups
    answer as Python's do. Non-ASCII digits and blanks, which Python reads, are
    refused. *)

val valid_name : string -> bool
(** [NAME_RE]: 1 to 48 of [A-Za-z0-9_-]. *)
