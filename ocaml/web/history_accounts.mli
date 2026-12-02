(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What History needs of the account aliases: the config folders of the
    native account profiles it indexes ([_sync_history_roots]) and, for one
    conversation, the accounts whose folder holds it ([_history_accounts]).
    The aliases are the configuration owner's ({!View_accounts}); this module
    only reads them. *)

type t

val none : t
(** No native profile mode: no folder is indexed and no account is offered. *)

val of_view : View_accounts.t -> t
(** [declared_accounts()] is {!View_accounts.refresh}, the cache is read after
    it, and the native profile mode is {!View_accounts.native_profile_mode}. *)

val of_state : native:(unit -> bool) -> refresh:(unit -> unit) -> state:(unit -> G5_aliases.state) -> t
(** The same from its three parts (the tests'). *)

val native_profile_mode : t -> bool
(** [_native_profile_mode()]. *)

val declared : t -> G5_aliases.state
(** The aliases after a refresh ([await declared_accounts()]). *)

val roots : t -> (Mesh_history_state.Agent.t * string) list
(** [_sync_history_roots]'s roots: for each declared alias in order, its Claude
    and Codex folder when it has one; none when the native profile mode is off. *)

type choice = { id : string; label : string }

val choices :
  t -> Mesh_history_state.Agent.t -> holders:string list -> choice list * bool
(** [_history_accounts]: the accounts whose folder holds a transcript of the
    conversation (in the order of its holders), and whether a folder that
    belongs to no account holds one too. [([], true)] for an agent other than
    Claude and Codex or without the native profile mode. *)

val choices_json : choice list * bool -> (string * Yojson.Safe.t) list
(** The fields the detail answer adds: [accounts] and [in_default_account] when
    an account holds it, none otherwise. *)
