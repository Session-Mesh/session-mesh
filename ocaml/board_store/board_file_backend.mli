(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The real backend: one private JSON file, an exclusive BSD [flock] on its
    sibling [.lock] file (the lock the former Python module took), atomic
    replacement, and quarantine of an unreadable file. It also holds the
    stored file's schema (versions 1 to 3). *)

include Board_store.BACKEND with type t = Board_ids.Store_path.t

val decode : string -> (Board_state.t * bool) option
(** The state of a stored file's text and whether it is of an older version;
    [None] for text that is not a valid store of version 1, 2 or 3. *)

val encode : Board_state.t -> string
(** The text of a version 3 store. *)
