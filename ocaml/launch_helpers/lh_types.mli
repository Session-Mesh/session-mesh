(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The values the launch helpers take and give: none is a bare string or
    integer at the interface. *)

(** An absolute path, as [str(Path(...))] writes it. *)
module Abs_path : sig
  type t

  val of_string : string -> t option
  (** [None] for a relative path or one holding a NUL; the text is normalised as
      [str(Path(text))]. *)

  val to_string : t -> string

  val ( / ) : t -> string -> t
  (** [Path(t) / name]. *)
end

(** A process environment in Python's [dict] order: one value per name. *)
module Env : sig
  type t

  val of_list : (string * string) list -> t
  (** A repeated name keeps its first position and its last value, as
      [dict(...)] does. *)

  val to_list : t -> (string * string) list
  val find : t -> string -> string option
end

(** The port the server listens on ([server.PORT]). *)
module Port : sig
  type t

  val of_int : int -> t option
  (** [None] outside 1..65535. *)

  val to_string : t -> string
end

(** One line typed into the session's interactive shell. *)
module Shell_line : sig
  type t = private string

  val unsafe_of_string : string -> t
  (** Only the builders of this library make one. *)
end

(** The two MCP servers Mesh injects ([agentmcp.MESH_SERVER_NAMES]). *)
module Server_name : sig
  type t = Board | Work | Notes

  val all : t list
  (** In [MESH_SERVER_NAMES] order. *)

  val to_string : t -> string
  (** [mesh-board], [mesh-work]. *)
end

type config = {
  install : Launch_install.t;  (** The bridges, the hook table. *)
  conf_dir : Abs_path.t;  (** [server.CONF_DIR]. *)
  port : Port.t;  (** [server.PORT]. *)
  source_dir : Abs_path.t;
      (** The resolved directory of [agentmcp.py], which holds the OpenCode and
          Copilot plugins. *)
  pty_socket : Abs_path.t;  (** [ptyhost.SOCK]. *)
  linux : bool;  (** [sys.platform == "linux"] ([OPENCODE_SWITCH_QUALIFIED]). *)
  process_env : Env.t;  (** [os.environ]. *)
  sys : Lh_sys.t;
}
(** The server's configuration the helpers read: what [server.py] and
    [agentmcp.py] fix at import time. *)
