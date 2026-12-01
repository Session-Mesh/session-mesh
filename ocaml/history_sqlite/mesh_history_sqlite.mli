(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The SQLite reads of the History index ([history.py]): OpenCode's store
    ([_oc_path], [_oc_open], [_oc_has], [_oc_kind], [_oc_iter], [_oc_valid],
    [_oc_rows], [search_db]) as a {!Mesh_history_opencode.STORE}, and the
    thread titles of codex's state databases ([_codex_titles]).

    Both open their database read-only ([mode=ro] URI, busy timeout 1 s, as
    [sqlite3.connect(..., timeout=1)]) and never write. Every SQLite failure of
    the store is raised as {!Mesh_history_opencode.Sql_error}.

    {b Deviation} (runtime-only, not visible in an answer that completes):
    [search_db] interrupts a running query from SQLite's progress handler
    (every 100000 instructions) when it is cancelled or after 20 s; the OCaml
    binding has no progress handler, so the store search checks the
    cancellation and the 20 s bound between two result rows, and once more
    before each table. A query that finds no row runs to its end. *)

val opencode_path : getenv:(string -> string option) -> string
(** [_oc_path]: [OPENCODE_DB] (absolute, or under the base directory) unless
    empty or [:memory:], else [opencode.db]; the base is
    [$XDG_DATA_HOME/opencode], or [$HOME/.local/share/opencode] when
    [XDG_DATA_HOME] is empty or unset. *)

val opencode_store :
  getenv:(string -> string option) -> (module Mesh_history_opencode.STORE)
(** The store at {!opencode_path}, read again at each [open_]. Values are
    mapped to {!Mesh_history_opencode.sql}; a message's [id] and a search hit
    that is not text become their decimal text (integers) or are dropped
    ([NULL]). *)

val codex_titles : db:string -> ((string * string) list, unit) result
(** [select id, title from threads where title != ''] of one codex state
    database, as [(str(id), str(title))] for each title that is truthy in
    Python; [Error ()] for any SQLite failure ([sqlite3.Error]). The path goes
    into the URI unquoted, as [_codex_titles] writes it. *)

(** {1 For the tests} *)

val uri_quote : string -> string
(** [urllib.parse.quote] with its default safe ["/"]. *)

val py_str : Sqlite3.Data.t -> string
(** [str()] of the Python value [sqlite3] gives for a column. *)
