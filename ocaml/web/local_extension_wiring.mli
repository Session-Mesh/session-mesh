(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The local session extension in [mesh-web]: {!Lx_server} given the PTY
    host's list, the store in the configuration directory and the binding of
    the owner's sign-in (master token and cookie generation). *)

val live_of_listing : Yojson.Safe.t -> Lx_server.live list option
(** The PTY host's [list] answer as incarnations: each row's [name], [created]
    and, as its agent, [meta.known_agent] when it is a known agent kind. A row
    without a name or a positive [created] is skipped; an answer that is not a
    list is [None]. *)

val binding : conf_dir:string -> Master_token.t -> unit -> string option
(** {!Lx_store.binding} of the login cookie the generation on disk gives;
    [None] when the generation cannot be read now ({!Mesh_generation.read}
    creates a missing file and repairs a damaged one, so a failure is
    transient or a permission, never a logout). *)

val write :
  (module Term_session.PTY) ->
  clock:float Eio.Time.clock_ty Eio.Resource.t ->
  sw:Eio.Switch.t ->
  Lx_protocol.session ->
  (Lx_server.host_writer, [ `Unavailable | `Denied | `Unsupported ]) result
(** Open one acknowledged, no-draft PTY-host writer for an incarnation. *)

val start :
  sw:Eio.Switch.t ->
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  clock:float Eio.Time.clock_ty Eio.Resource.t ->
  Front_env.t ->
  socket_path:string ->
  project_client_id:string option ->
  upload:(string -> string -> int -> Lx_server.upload option) option ->
  describe_document:(Lx_protocol.session -> string -> string -> string list ->
    (string * string, [ `Unavailable | `Out_of_scope | `Too_large ]) result) option ->
  document:(Lx_protocol.session -> Lx_protocol.document_read ->
    (Lx_protocol.document_chunk, [ `Unavailable | `Out_of_scope | `Too_large ]) result) option ->
  project:(Lx_protocol.session ->
    (Yojson.Safe.t, [ `Unavailable | `Out_of_scope | `Too_large ]) result) ->
  (Lx_server.t, string) result
