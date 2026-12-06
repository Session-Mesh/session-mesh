(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What the front server reads from its environment, the variables of
    [server.py]: [MESH_PORT], [MESH_HOST], [MESH_ALLOW_NON_LOOPBACK], and the
    runtime directory of the PTY host ([MESH_RUNTIME_DIR], [XDG_RUNTIME_DIR]),
    which holds the backend's socket. Each value is checked once, here, and then
    carried by an abstract type. *)

module Port : sig
  type t
  (** A TCP port, 1 to 65535. *)

  val of_string : string -> (t, string) result
  (** {pre} ASCII decimal digits only, at most 5, value in 1..65535.
      {violators} [" 7690"], ["+7690"], ["7_690"], ["0"], ["65536"]: refused,
      where Python's [int()] accepts the first three. *)

  val to_int : t -> int
end

module Listen_host : sig
  type t
  (** An address the front may listen on: loopback (127.0.0.0/8, exactly [::1],
      the word [localhost]), or anything once [MESH_ALLOW_NON_LOOPBACK=1], as
      [checked_listen_host] in [server.py]. *)

  type refusal = Not_loopback of string

  val check : allow_non_loopback:bool -> string -> (t, refusal) result
  val to_string : t -> string
  val is_loopback : t -> bool
end

module Backend_socket : sig
  type t
  (** [<runtime dir>/session-mesh/web-<port>.sock], where [server.py] listens
      when [MESH_FRONT=1] ([front_socket]). Built only from a validated runtime
      directory and a {!Port.t}. *)

  val make : runtime_dir:Mesh_platform.runtime_dir -> Port.t -> t
  val path : t -> string
end

type t = {
  port : Port.t;
  host : Listen_host.t;
  backend : Backend_socket.t;
  pty_socket : string;  (** the PTY host's socket, for its [list] *)
  conf_dir : string;  (** [MESH_CONF_DIR], as [meshpaths.py] reads it *)
  trust_proxy : bool;  (** [MESH_TRUST_PROXY=1] *)
  local_extension : string option;
      (** [MESH_LOCAL_EXTENSION=1] (off otherwise, whatever the value): the
          socket of the local session extension,
          [<runtime dir>/session-mesh/extension-<port>.sock]. Only [mesh-web]'s
          composition serves it (docs/local-extension.md). *)
}

type error =
  | Bad_port of string
  | Refused_host of Listen_host.refusal
  | No_runtime_dir of string
  | Bad_conf_dir of string

val error_message : error -> string

val read : getenv:(string -> string option) -> (t, error) result
(** [MESH_PORT] (default 7690), [MESH_HOST] (default 127.0.0.1), the runtime
    directory as {!Mesh_platform.runtime_dir} resolves and validates it, the
    configuration directory as {!Mesh_paths.conf_dir}. *)
