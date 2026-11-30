(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The per-agent readers of [history.py]: one function per transcript line
    (claude, codex, pi, gemini, copilot, agy), the Vibe store reader, the
    file-name rules ([_finish]), and the incremental parse of one source file
    ([_parse]).

    The readers follow the Python ones step by step, so that a line of an
    unexpected shape raises {!Mesh_history_py.Bad_line} at the point where
    Python raises, and what was changed before stays changed. *)

open Mesh_history_state

val feed_line : Agent.t -> state -> Yojson.Safe.t -> unit
(** The reader of a line of the agent's transcript. [Vibe] and [Opencode] have
    no line transcript: they do nothing.
    @raise Mesh_history_py.Bad_line *)

val text : Yojson.Safe.t -> string
(** [history._text]: the text of a claude-style [content]. @raise Bad_line *)

val parts : Yojson.Safe.t -> string
(** [history._parts]. *)

val auto_prefixes : string list
(** [history._AUTO]: the starts of a user turn that is not a prompt. *)

val id_ok : string -> bool
(** [history._ID] fullmatch. *)

val vibe_chunk : session_dir:string -> string -> (string * string) list option
(** [history._vibe_chunk]: the (role, text) pairs of one chunk, [None] when it
    cannot be read. *)

val vibe_plan :
  session_dir:string ->
  string list ->
  (bool * (string * (string * string) list) list) option
(** [history._vibe_plan]. *)

val read_json_file : ?limit:int -> string -> Yojson.Safe.t option
(** [history._read_json]: [None] when absent, too big or not JSON. *)

val workspace_title : string -> string
(** [history._workspace_title]. *)

val stat_stamp : string -> Agent.t -> (int * int) option
(** [history._stat]: (mtime in ns, size), [None] when gone. *)

val parse :
  rand:(unit -> int) -> string -> Agent.t -> entry option -> entry option
(** [history._parse]: the entry of the file brought up to date reading only what
    was appended; the same physical entry when nothing changed; [None] when the
    file is gone. Exceptions other than [Bad_line] (an unreadable file)
    propagate: the caller isolates them ({!Mesh_history_index}). *)

val size_of : path:string -> sid:string option -> Agent.t -> int
(** [history._size]: the bytes a conversation takes (a Vibe folder, a claude
    session folder next to the transcript). *)

val line_limits : Mesh_jsonl_value.limits
(** The bound applied to a transcript line (64 MiB, depth 1000): Python has no
    bound but its recursion limit. *)
