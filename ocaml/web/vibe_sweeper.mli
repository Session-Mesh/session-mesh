(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The sweeper of Vibe's per-launch hooks directories
    ([server.start_vibe_hooks_sweeper], [server.sweep_vibe_hooks] and
    [agentmcp.purge_vibe_hooks], [agentmcp.remove_vibe_hooks_dir]).

    A launch of Mistral Vibe makes [CONF_DIR/mesh-vibe-hooks/<launch id>]
    (read-only, holding [.vibe/hooks.toml]) and records its id as the
    [vibe_hooks] of the session's meta in the PTY host. Nothing else removes it
    when the session ends, a launch fails or the server crashes, so every
    {!every} seconds the entries that no session of the host claims are
    deleted.

    {b Selection rule.} An entry of the hooks root is deleted when its name is
    not the [meta.vibe_hooks] of any item of the host's [list] reply and its own
    modification time ([lstat], a link is judged by itself) is at least
    {!grace} seconds old (a launch in flight has made its directory and is not
    in the host's list yet). Nothing is deleted while the host does not answer
    with a list, or when an item names its [vibe_hooks] with an array or an
    object.

    {b Trust boundary.} The sweeper deletes as the server's user, inside the
    hooks root only: the root must be a directory (not a link) of the current
    user; a link is unlinked and never entered, at any depth; each directory
    is made writable through a descriptor that is checked to be that very
    directory (a path swapped for a link between the [lstat] and the [chmod] is
    refused); the walk is iterative. Only that [chmod] is pinned: [readdir],
    [lstat] and [unlink] resolve the full path again at each call, so a writer
    of the same user racing the walk can redirect it (as with
    [agentmcp.remove_vibe_hooks_dir]). That gains no privilege, since agents
    already run with the user's rights (SECURITY.md). Only a descriptor-relative
    walk ([openat], [fdopendir], [unlinkat]) would close the window (possible
    follow-up). *)

val dirname : string
(** [agentmcp.VIBE_HOOKS_DIRNAME]: ["mesh-vibe-hooks"]. *)

val grace : float
(** [agentmcp.VIBE_HOOKS_GRACE]: 300 s. *)

val every : float
(** The period of {!run}: 60 s. *)

val remove_tree : string -> unit
(** [agentmcp.remove_vibe_hooks_dir]: removes the path and what it holds,
    without following any link; a missing path is not an error.
    @raise Unix.Unix_error or [Sys_error] when an entry cannot be removed. *)

val purge :
  ?log:(string -> unit) ->
  ?remove:(string -> unit) ->
  conf_dir:string ->
  keep:string list ->
  grace:float ->
  now:float ->
  unit ->
  int
(** [agentmcp.purge_vibe_hooks]: the number of entries removed. A missing root,
    or one that is neither a directory nor a link (a regular file, say), removes
    nothing and logs nothing, as Python; a root that is a link or belongs to
    another user is refused (logged, nothing removed). An entry that cannot be
    removed is logged and does not stop the others. Names and error texts are
    escaped in the lines. [purge] logs at every call: wrap [log] with {!once}
    to log each distinct line a single time. [remove] is {!remove_tree}
    (replaceable for the tests). Blocking: run it in a thread. *)

val once : (string -> unit) -> string -> unit
(** [once log] is a logger that passes a given line to [log] the first time
    only (a bounded in-memory set, emptied when it reaches 1024 lines), so a
    permanent refusal or an undeletable entry is not repeated every {!every}
    seconds. A line is remembered once [log] has returned, so a failed print is
    tried again at the next call. An exception of [log] is swallowed, except
    the cancellation of the fiber, [Out_of_memory] and [Stack_overflow]. *)

type root = Sweep | Ignore | Refuse of string

val classify_root : uid:int -> Unix.LargeFile.stats -> root
(** The decision on the hooks root from its [lstat] result: a directory of
    [uid] is swept; one of another user, or a link, is refused (the reason);
    anything else is ignored. Pure, for the tests. *)

val make_writable : string -> Unix.LargeFile.stats -> unit
(** [make_writable path seen]: [chmod 0700] through a descriptor opened on
    [path], refused with [ENOTDIR] unless it is a directory with the device and
    inode of [seen] (the [lstat] taken earlier). Exposed for the tests. *)

val keep_of_listing : Yojson.Safe.t -> string list option
(** The [vibe_hooks] ids claimed by the items of a host [list] reply. [None]
    when the reply is not an array, or an item's [vibe_hooks] is an array or an
    object (Python's set of claims then raises and the round deletes nothing). *)

type deps = {
  list : unit -> Yojson.Safe.t option;
      (** The host's [list] reply; [None] when it does not answer or refuses. *)
  purge : keep:string list -> int;
      (** {!purge} on the configuration directory and the current time, in a
          thread. *)
  sleep : float -> unit;
  log : string -> unit;
}

val sweep : deps -> int
(** One round: 0 when the list is unavailable. *)

val run : deps -> 'a
(** Never returns; a daemon fiber. A round that fails is logged and the next
    one runs; the first round runs at once. *)
