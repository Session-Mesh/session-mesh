(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What a Claude transcript and a Codex rollout say of the conversation
    ([_claude_transcript], [_codex_rollout] and their helpers). The text is
    written by another program: a line that is not JSON is skipped, never
    fatal. The functions take the lines the caller read from the file's tail
    and its modification time; they read nothing. *)

val json_line : string -> Yojson.Safe.t option
(** [_json_line]: one line as JSON, [None] when it is not (or nested deeper
    than 900 levels, where Python hits its recursion limit near 1000). A line
    holding an escaped lone surrogate reads with U+FFFD in its place. *)

val py_str : Yojson.Safe.t -> string
(** [str(value)] of a decoded JSON value, as Python prints it (strings
    verbatim, containers as their [repr]). *)

val claude_said : Yojson.Safe.t -> string option
(** [_claude_said] on a message's content: its last block's text, or the tool
    it asks to run ("⚙ Bash · git push", "❓ question"). Not clipped. *)

val claude_choices : Yojson.Safe.t -> string list option
(** [_claude_choices]: the labels (clipped to 40) of a single single-choice
    question the message ends with. *)

val claude : lines:string list -> mtime:float -> Yojson.Safe.t
(** [_claude_transcript]: [{title, last, updated, cwd, said, choices,
    ask_id}]. *)

val text_blocks : Yojson.Safe.t -> string
(** [_text_blocks] *)

val codex_reply : kind:Yojson.Safe.t -> Yojson.Safe.t -> string option
(** [_codex_reply kind payload]. *)

val codex : lines:string list -> mtime:float -> Yojson.Safe.t
(** [_codex_rollout]: [{last, updated, cwd, status: null, said}]; the state
    depends on the clock and is the caller's. *)
