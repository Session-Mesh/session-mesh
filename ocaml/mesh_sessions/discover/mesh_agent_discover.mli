(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [discover.describe] and [discover.agent_info] for every agent kind, as
    [discover.py] computes them on Linux: [claude_info], [codex_info] (with
    the listing's [_CodexView] and the rollout header cache [META_FILE]),
    [pi_info], [opencode_info] (the same SQL on OpenCode's store, opened
    read-only), [gemini_info], [agy_info], [copilot_info] and [vibe_info].
    The fields come in Python's insertion order.

    What differs from Python is listed in [ocaml/README.md] ("Library:
    front_listing"): JSON is decoded by the shared decoder (an escaped lone
    surrogate reads as U+FFFD, a byte order mark or UTF-16 text is refused),
    a FIFO or device is not opened, and two rollouts written at the same
    instant are taken in directory order where Python takes its set order.

    {b Exceptions.} Where Python lets an exception escape [describe] (a
    rollout removed between its listing and its [getmtime], a non-string
    conversation id compared as text, an OpenCode time that is not a
    number), {!Describe_failed} is raised: the caller's round fails as
    [server.py]'s does. *)

type json = Yojson.Safe.t

exception Describe_failed of string

type t
(** What [discover] keeps across listings: the [_tail_lines] cache and the
    rollout header cache ([_meta_cache], [META_FILE]). *)

val create : home:string -> cache_dir:string option -> getenv:(string -> string option) -> t
(** [home]: [discover.HOME]. [cache_dir]: [meshpaths.CACHE_DIR] (where
    [codex-rollout-meta.json] is), [None] when unknown (nothing stored).
    [getenv] reads [PI_CODING_AGENT_DIR], [XDG_DATA_HOME] and [VIBE_HOME] at
    each description, as Python reads [os.environ]. *)

type view
(** One listing ([discover.listing_scope]): its process table and its
    [_CodexView]. *)

val view : t -> Mesh_agent_round.t -> view

val agent_info : ?claude_profile:(int -> (string * string) option) -> t -> view -> pid:int -> kind:string -> (string * json) list
(** [agent_info(pid, kind)]: the agent's fields, then [pid] and [argv].
    @raise Describe_failed *)

val describe : ?claude_profile:(int -> (string * string) option) -> t -> view -> sid:int -> json
(** [describe(procs, sid)]: [{"cwd", "cmd", "agent"}].
    @raise Describe_failed *)

val describe_frame : Mesh_agent_round.t -> Mesh_agent_session.frame -> sid:int ->
  info:(pid:int -> kind:string -> (string * json) list) -> json
(** Shared session rendering with a caller-selected client reader. Process
    selection and the reader must come from the same observation round. *)

val opencode_session_exists : home:string -> environ:(string * string) list -> string -> bool
(** [opencode_session_exists(sid, environ)]: OpenCode's store of [environ]
    ([XDG_DATA_HOME], else [HOME] or [home], then [~] expanded with [home])
    holds the conversation, opened read-only. [home]: [discover.HOME].
    Deviation: only [~] and [~/] are expanded, not [~user] (profile roots
    are absolute). *)

val save_rollout_meta : t -> unit
(** [save_rollout_meta]: at the end of a listing, write [META_FILE] when the
    header cache learned something. *)
