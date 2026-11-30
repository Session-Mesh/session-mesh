(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Group G1 of the route port, answered by the front: the work relay and the
    project routes, all of the [Owner] class.

    - [POST /api/work/v1]: [api_work] ({!Mesh_work_api.relay});
    - [POST /api/projects/v1]: [api_projects] ({!Mesh_work_api.Projects});
    - [POST /api/projects/artifacts/v1]: [projectartifacts.handle];
    - [POST /api/projects/issues/v1]: [projectissues.handle].

    [GET /api/portfolio/diff/{selector}] stays forwarded: its selectors are
    signed with [server.py]'s per-process [DIFF_SELECTOR_KEY] when it lists the
    sessions, so only [server.py] can check them until the session list moves to
    the front.

    Each handler takes an [Auth.owner Auth.request]: binding one to a route of
    another class does not compile. *)

type json = Yojson.Safe.t

type backends = {
  work : Mesh_work_api.caller -> body:string -> Mesh_work_api.outcome;
  project_host : json -> Host_request.outcome;
  artifacts :
    body:string ->
    disconnected:(unit -> bool) option ->
    Mesh_project_reads.Project_artifacts.http_reply;
  issues :
    body:string ->
    disconnected:(unit -> bool) option ->
    Mesh_project_reads.Project_issues.http_reply;
}
(** What the handlers call; the test double is any value of this record. *)

val routes : backends -> Route_handler.native list
(** The four native routes, in registry order. *)

val real_backends :
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  clock:_ Eio.Time.clock ->
  mgr:_ Eio_unix.Process.mgr ->
  getenv:(string -> string option) ->
  install_dir:string ->
  pty_socket:string ->
  backends
(** The work programs found as [fsutil.helper_command] finds them from
    [install_dir] (the directory of [server.py] and [static/]), the PTY host at
    [pty_socket], and the project readers with their real runners. *)

val project_host :
  (json -> Host_request.outcome) -> Mesh_project_reads.Project_native.host
(** [server.host] for the readers: a refusal is the 400 of its text, a host that
    does not answer the 503; an [error] that is not text raises
    {!Mesh_project_reads.Pyjson.Shape}, the [TypeError] the readers answer
    [reader-invalid]. *)
