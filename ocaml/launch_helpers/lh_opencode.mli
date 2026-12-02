(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server._opencode_command]: the line that starts an OpenCode session, and
    the notice it carries, from the version of the [opencode] Mesh resolves
    ([agentmcp.opencode_resolved]). 1.x gets the v1 inline configuration; 2.x
    [--standalone], the v2 configuration (servers the user's configuration
    disables left out) and a resumed conversation checked in OpenCode's store;
    any other major, or an unreadable version, no injection and no session
    token. *)

open Lh_types

(** What [opencode_resolved] found. *)
type major =
  | Not_found
      (** No [opencode] on [~/.local/bin], [~/.opencode/bin] or [PATH]. *)
  | Unreadable  (** Found, [--version] could not be read. *)
  | V1
  | V2
  | Unsupported  (** Another major. *)

type notice =
  | Opencode_unsupported  (** [opencode-unsupported]. *)
  | Opencode_unreadable  (** [opencode-unreadable]. *)

val notice_to_string : notice -> string

type cache
(** [agentmcp._opencode_version_cache]: versions read, by real path, file
    identity, size and timestamps. One per server. *)

val cache : unit -> cache

val resolved : config -> cache -> Env.t -> string option * major
(** [agentmcp.opencode_resolved(environ)]: the executable (as [shutil.which]
    found it) and its major. *)

val version : config -> cache -> string -> Env.t -> string option
(** [agentmcp.opencode_version(executable, environ)]: [--version] of the
    executable, read and cached as {!resolved} reads it; [None] when it
    cannot be read. *)

type profile = { id : string; context_revision : string }
(** A selected OpenCode profile (relaunch with an account context). *)

type request = {
  command : string;  (** The launch's command text, split as [shlex.split]. *)
  cwd : string;
  env : Env.t;  (** The launch's environment ([environ], else [os.environ]). *)
  fresh : bool;
  require_v2 : bool;
  profile : profile option;
  require_lock : bool;
  helper : string option;  (** [work_command("mesh-platform")]. *)
}

val default_request : config -> command:string -> request
(** [_opencode_command(command)]: [cwd="/"], [os.environ], every flag off, no
    profile. *)

val opencode_command :
  config -> cache -> request -> (Shell_line.t * notice option) Lh_error.r
(** {post} the line starts with [env]; with 1.x or 2.x it sets
    [OPENCODE_CONFIG_CONTENT] (no secret in it), else it unsets
    [MESH_SESSION_TOKEN] and a notice is given.
    {violates} [Conflict] for: a profile that needs OpenCode 2 or its locking
    launcher and cannot have it, [resumeargs.OpenCode2Refused], several session
    selectors, an unknown conversation, a resume with an unsupported or
    unreadable version, an unusable route socket directory; [Crash] for a
    command [shlex.split] refuses. *)

(** {1 Pieces, for the tests} *)

val resumed_id : string list -> string option Lh_error.r
(** [server._opencode_resumed_id(words)]. *)

val config_v1 : config -> Lh_common.Reach.t -> string
(** [agentmcp.opencode_config(reach=...)]. *)

val config_v2 :
  config -> Lh_common.Reach.t -> disabled:Server_name.t list -> string
(** [agentmcp.opencode_config_v2(reach=..., disabled=...)]. *)

val user_disabled_servers :
  config -> cwd:string -> Env.t -> Server_name.t list option
(** [agentmcp.opencode_user_disabled_servers(cwd, environ)]. *)

val file_uri : string -> string
(** [Path(path).as_uri()] of an absolute path. *)
