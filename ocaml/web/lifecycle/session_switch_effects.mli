(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The effects an approved account switch needs before and around its stop,
    as server.py writes them: the carry helper pinned ([_carry_helper_snapshot]),
    the carry's environment ([_carry_env]) and the legacy switch's durable
    marker ([_legacy_switch_begin], [_legacy_check_active],
    [_legacy_switch_end]) that keeps the backend-profile migration out until
    the switch's outcome is known.

    Every function blocks: call it from a system thread.

    {b Deviation.} OCaml's [Unix] has no [dir_fd] operations: the marker, the
    lock file and the migration files are named by path under the held
    configuration directory, whose identity is checked against the held
    descriptor before and after each step (as [_legacy_verify_directory]).
    The directory is the owner's private [MESH_CONF_DIR]. *)

type json = Yojson.Safe.t

val helper_snapshot : ?max_bytes:int -> string option -> (json, G7b_switch.accounts_failure) result
(** [_carry_helper_snapshot]: [[path, identity, sha256]] of the helper's real
    path (a regular file of at most [max_bytes], 128 MiB by default, unchanged
    while it was read), or [AccountsUnavailable] ([helper-unavailable]). *)

val carry_env : child_env:(string * string) list -> getenv:(string -> string option) -> string -> (string * json) list
(** [_carry_env(kind)]: [work_child_env()], with [CLAUDE_CONFIG_DIR] or
    [CODEX_HOME] when it is set to an absolute folder (not for Pi). *)

type lease
(** A held legacy switch: the migration lock, the configuration directory,
    the marker this switch wrote, and its phase. *)

val legacy_switch_begin :
  conf:string -> request_id:json -> name:json -> created:json -> (lease, G7b_error.t) result
(** [_legacy_switch_begin]: 409 ["Account migration or switch is busy; nothing
    was stopped"] when another switch runs in this process, the lock is held,
    the lock file or the directory is not the expected one, a migration file
    exists, or the marker cannot be created (an incomplete marker is left in
    place). *)

val legacy_phase : lease -> G7b_launch.Phase.t
(** Its check is [_legacy_verify_directory] on the held directory (409 when it
    changed). *)

val legacy_switch_end : lease -> completed:bool -> (unit, G7b_error.t) result
(** [_legacy_switch_end]: when [completed], the marker removed if it is still
    the file this switch wrote ([Os_error] otherwise, the marker kept); the
    lock, the directory and the process's turn released in every case. *)
