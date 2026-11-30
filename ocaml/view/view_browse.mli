(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [browse.py]: directory listings for the sidebar's file tree, under the
    same roots and protections as [/view]. Page-only (cookie or master
    token): the route's authentication is the server's. *)

val max_entries : int
(** 2000. *)

type entry = { name : string; dir : bool; size : int option; link : bool }
(** [size]: [0] for a directory, [None] when the entry cannot be stat'ed (a
    dangling link). [dir] and [size] follow links; [link] does not. *)

type listing = {
  path : View_path.resolved View_path.t;
  parent : string option;  (** [None] at the root of the view. *)
  entries : entry list;
      (** Directories first, then by lower-cased name; without the protected
          entries ({!View_policy.listed_entry_protected}), which [browse.py]
          lists by name. *)
  truncated : bool;  (** [max_entries] entries read, shown or not. *)
}

val resolve_dir : View_policy.t -> string -> bases:string list -> (View_path.resolved View_path.t, View_policy.error) result
(** [_resolve_dir]: each candidate (the absolute path, or the relative one
    under each base, home by default) is refused when lexically protected,
    skipped when it cannot be resolved, refused when outside the roots or
    protected once resolved, and kept when it is a directory. *)

val listing : View_policy.t -> string -> bases:string list -> (listing, View_policy.error) result
(** The first [max_entries] entries of the directory, in the system's
    order, sorted. *)

val request : View_policy.t -> Yojson.Safe.t -> (listing, View_policy.error) result
(** [api_ls]'s body: an object whose [path] passes [_clean_path_arg]
    ([Path_expected] otherwise), [base] and [bases] cleaned; a key given
    twice counts with its last value, as in [json.loads]. *)

val listing_json : listing -> View_json.t
(** The object [api_ls] answers with, keys in Python's order. *)
