(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The [MESH_MESH_HISTORY_CMD] override of the conversation-name registry and
    of the whiteboard store ([fsutil.helper_command("mesh-history")] and
    [fsutil.native_frame]).

    Without the variable, the web front serves both stores in process, with the
    code of [mesh-history] itself ({!Conversation_protocol},
    [Board_protocol]); [server.py] starts the installed [mesh-history]
    instead. With it, every registry and whiteboard frame goes to that
    executable as [server.py] sends it: one process per frame, started with
    [[command; flag]], in [/], stderr discarded, with only [PATH],
    [MESH_CONF_DIR] and [MESH_CONVERSATION_LIFELINE] in its environment. The
    lifeline is the read end of a pipe whose write end only this process holds,
    so a helper started through a wrapper abandons a pending write when the
    server dies; a wrapper that closes inherited descriptors makes the helper
    exit 75, which is refused. *)

type source =
  | In_process  (** the variable is not set *)
  | Command of string  (** an absolute path to a regular file *)
  | Missing  (** set, but not an absolute path to a regular file *)

val source : getenv:(string -> string option) -> source

val required : what:string -> string
(** ["mesh-history with <what> support is required"]: the error of {!Missing}. *)

val exchange :
  command:string ->
  flag:string ->
  what:string ->
  conf_dir:string ->
  string ->
  (Yojson.Safe.t, string) result
(** [native_frame(flag, request, what, conf_dir)] with the request already
    serialised (without its newline): the decoded reply, an object whose
    [version] is the integer 1, or the message of the [RuntimeError] Python
    raises (["invalid mesh-history <what> response"], ["incompatible ..."],
    ["mesh-history <what> lifetime signal unavailable"], or the start
    failure). Waits for the helper with no time limit, as Python does: call it
    from a thread. A failed reply may follow a committed write. *)

val conversation_failed : string
(** ["mesh-history conversation-name operation failed or helper is
    incompatible"] *)

val registry_unreadable : Yojson.Safe.t -> bool
(** The reply is [{"version": 1, "error": "registry_unreadable"}], its two
    members in either order, as Python's dict comparison accepts it. *)

val conversation :
  ?getenv:(string -> string option) ->
  conf_dir:string ->
  Yojson.Safe.t ->
  (Yojson.Safe.t, string) result
(** One request to the conversation-name registry of [conf_dir]
    ([conversation-names.json]): in process ({!Conversation_protocol.execute})
    without the override, else through {!exchange} with
    [--conversation-names]. [Error] is the message of the [RuntimeError]
    Python raises; the reply is not judged further. [getenv] defaults to the
    process environment. *)

val board :
  ?getenv:(string -> string option) ->
  conf_dir:string ->
  in_process:(string -> string option) ->
  string ->
  string option
(** One whiteboard-store frame: [in_process frame] without the override,
    else through {!exchange} with [--board-store]. [None] is the
    [BoardStorageError] of [board._request] (a missing or failing helper). *)
