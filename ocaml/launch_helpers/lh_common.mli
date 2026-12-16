(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What the six helpers share: the mesh's reach ([_mesh_reach_env]), the
    servers Mesh injects ([agentmcp.mesh_servers]), and Python's path, JSON and
    file-test idioms over {!Lh_sys.t}. *)

open Lh_types

(** {1 Reach} *)

(** [server._mesh_reach_env()]: [MESH_CONF_DIR], [MESH_PORT], then
    [MESH_MCP_TRACE_JOURNAL] and [MESH_MCP_TRACE_PLUGIN] when the process
    environment holds them as absolute paths. Never a credential. *)
module Reach : sig
  type t

  val to_list : t -> (string * string) list
end

val mesh_reach_env : config -> Reach.t

(** {1 Servers} *)

type server = {
  name : Server_name.t;
  command : string;
  args : string list;
  env : (string * string) list;  (** Literal values only, never a credential. *)
  identity_env : string list;
      (** The names a client receives as references or expansions. *)
}
(** [agentmcp.MeshServer] ([args] is always empty). *)

val mesh_servers :
  config ->
  Launch_agent.Agent.t ->
  reach:Reach.t option ->
  bridge:string option ->
  server list
(** [agentmcp.mesh_servers(kind, reach, bridge)]: none without the board bridge
    (the installed one, or [bridge]), then the board and, when installed, the
    tracker. *)

(** {1 Files} *)

val is_file : Lh_sys.t -> string -> bool
val is_dir : Lh_sys.t -> string -> bool
val exists : Lh_sys.t -> string -> bool
val is_symlink : Lh_sys.t -> string -> bool

val is_executable : Lh_sys.t -> string -> bool
(** [agentmcp._is_executable]: a regular file (links followed) with [X_OK]. *)

val mkdir_p :
  Lh_sys.t -> string -> int -> parents:bool -> exist_ok:bool -> unit Lh_sys.r
(** [Path.mkdir(mode, parents, exist_ok)] (parents made with mode 0777). *)

val mkdtemp : Lh_sys.t -> dir:string -> prefix:string -> string Lh_sys.r
(** [tempfile.mkdtemp(prefix=..., dir=...)]: a new directory (mode 0700) named
    from {!Lh_sys.t.candidate_name}, another name tried on [EEXIST]; the
    absolute path. *)

val mkstemp_write :
  Lh_sys.t ->
  dir:string ->
  prefix:string ->
  suffix:string ->
  perm:int ->
  string ->
  string Lh_sys.r
(** [tempfile.mkstemp] then the bytes written: the new file's path. *)

(** {1 Paths} *)

val path_join : string -> string -> string
(** [str(Path(a) / b)]. *)

val os_path_join : string -> string -> string
(** [os.path.join(a, b)] for a relative [b]. *)

val abspath : Lh_sys.t -> string -> string
(** [os.path.abspath]. *)

val which : Lh_sys.t -> string -> path:string -> string option
(** [shutil.which(name, path=path)] of Python 3.12 on POSIX. *)

(** {1 JSON} *)

val dict : Yojson.Safe.t -> Yojson.Safe.t
(** The value as Python's [json.loads] builds it: a repeated key keeps its first
    position and its last value, at every depth. *)

val set :
  string ->
  Yojson.Safe.t ->
  (string * Yojson.Safe.t) list ->
  (string * Yojson.Safe.t) list
(** [d[key] = value]: in place when present, else last. *)

val dumps : Yojson.Safe.t -> string
(** [json.dumps(value, separators=(",", ":"))]. *)

(** {1 pathlib's tests}

    [Path.exists()], [Path.is_dir()] and [Path.is_symlink()] are [False] for
    [ENOENT], [ENOTDIR], [EBADF] and [ELOOP] and raise any other [OSError]
    (where [os.path]'s tests above answer [False]). *)

val pl_exists : Lh_sys.t -> string -> bool Lh_sys.r
val pl_is_dir : Lh_sys.t -> string -> bool Lh_sys.r
val pl_is_symlink : Lh_sys.t -> string -> bool Lh_sys.r
