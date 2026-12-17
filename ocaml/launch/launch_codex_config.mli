(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The Codex [-c]/[--config] reading of [agentmcp.py] that the command builders
    use, on argv words.

    {b Conservative fallback.} Where {!Launch_toml} reports [Unsupported] (an
    integer beyond 63 bits, deep nesting, a key of more than 1000 parts), the
    word is kept: {!without_free} then returns its argument unchanged, so the
    restriction scan sees every word and can only refuse more than Python, never
    less. *)

val dotted_key : string -> string list option
(** [agentmcp._dotted_key]: the parts of a TOML dotted key, or the plain split
    on [.] (each part stripped) when it is not one. [None] only for
    [Unsupported]. *)

val items : string list -> (string list * string option) list
(** [agentmcp.codex_config_items]: argv as [(words, value)], the value of a
    [-c]/[--config] item in any form Codex accepts ([-c v], [--config v],
    [--config=v], [-c=v], [-cv]). *)

val without : string list list -> string list -> string list
(** [agentmcp.without_codex_config(argv, keys)]. *)

val raw_output_key : string list
(** [["tui"; "raw_output_mode"]]. *)

val without_free : string list -> string list
(** [agentmcp.without_free_codex_config]: argv without the items that restrict
    nothing (board servers, [tui.raw_output_mode], [model]), items holding a
    control character moved to the end. It feeds only the restriction scan,
    which reads option names: an override Python rewrites (a Mesh server limited
    to the user's restrictions) keeps its original words here, with the same
    option name. *)

(** {1 What [agentmcp.inject] does to a Codex command} *)

val strip_board : ?notes_enabled:bool -> string list -> (string list, [ `Unsupported ]) result
(** [agentmcp._strip_codex_board]: argv without the board servers it
    configures, whichever installation wrote them; on a Mesh server's name only
    the user's restrictive limits stay, an override rewritten to them when it
    held more. [Error `Unsupported] where {!Launch_toml} cannot read a value
    Python reads: the caller refuses the command rather than guess. *)

val with_project_hooks :
  (string * string) list -> string list -> (string list, [ `Unsupported ]) result
(** [agentmcp._with_codex_hooks(argv)] with the current project hooks as
    [(event, item)] ([_codex_hook_item]): argv without any Mesh project hook it
    carried, then each current one whose event the argv does not set. *)
