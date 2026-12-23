(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The account aliases' login folders that [/view] refuses, kept current as
    [server.py]'s [declared_accounts] keeps them: the declared aliases are read
    again when their files changed ([_accounts_signature]), by the same program
    ([mesh-platform accounts list <conf>/accounts.json]), checked as
    [_refresh_declared_accounts] checks them ({!G5_aliases.declared_of_answer}),
    and every folder declared now or before is given to the view policy. The
    cache ([_ACCOUNTS]) is the configuration owner's ({!Front_config.Accounts}),
    and refreshes run one at a time under its lock
    ({!Front_config.with_accounts_refresh}): the view routes, [GET /api/config],
    the [/api/dirs] routes, the launch settings writes and the owner's
    background refresh share one cache.

    {b The history of protected folders} ([accounts-protected.json]):
    - [Read_only]: [server.py] writes it and keeps running behind the front,
      which never writes it. Each refresh merges what the file holds now, the
      folders this process protected before, and the folders declared now
      ({!G5_aliases.merge_protected}): the front protects at least what
      [server.py] protects, never less.
    - [Write]: the front is the only server ([_protected_folders]): the folders
      of the last refresh, or the file's the first time, merged with the
      declared ones, and the file replaced (0600, [json.dumps]) when they
      changed. *)

type t

type program_answer =
  | Helper_unavailable
      (** No program, it could not start, or no answer within 10 s
          ([AccountsUnavailable] with code [helper-unavailable]). *)
  | Answered of { code : int; output : string }

type history = Read_only | Write

val create :
  hub:Front_config.t ->
  history:history ->
  conf_dir:string ->
  list_accounts:(unit -> program_answer) ->
  apply:(string list -> unit) ->
  sleep:(float -> unit) ->
  log:(string -> unit) ->
  t
(** [list_accounts] runs [mesh-platform accounts list <conf>/accounts.json];
    [apply] receives the protected folders after each refresh (the view policy's
    [deny_account_files]); [sleep] waits between the retries of an unavailable
    program (0.05 s, then 0.1 s). Nothing is read before the first {!refresh}.
    [hub] must be started. *)

val refresh : t -> (unit, [ `Protection_unavailable ]) result
val refresh_traced : int option -> t -> (unit, [ `Protection_unavailable ]) result
(** [refresh_document_account_protection]: the aliases read again when their
    files changed since the last refresh (always, the first time), the
    protected folders given to [apply]. {b post} [Error] (the 503 "Protected
    folder unavailable") in the native profile mode ([backend-profiles.json]
    or [backend-profiles.migrated] in the configuration folder) when the
    aliases were not read whole. Refreshes run one at a time. *)

val accounts : t -> Front_config.accounts
(** The cache as the last refresh left it ([_ACCOUNTS]). *)

val aliases_for_wake :
  t -> (G5_aliases.Alias.t list, [ `Unavailable ]) result
(** Refresh and take the alias snapshot under the same lock. A transient
    helper failure keeps notifications pending even with legacy accounts. *)

val native_profile_mode : t -> bool
(** [_native_profile_mode()]: [backend-profiles.json] or
    [backend-profiles.migrated] in the configuration folder, as a link too. *)

val unavailable_text : string
(** ["Protected folder unavailable"]. *)

val run_program :
  mgr:_ Eio_unix.Process.mgr ->
  clock:_ Eio.Time.clock ->
  command:string option ->
  env:(string * string) list ->
  conf_dir:string ->
  unit ->
  program_answer
(** [_accounts_program("list", accounts.json)]: [command] is the program found
    as [fsutil.helper_command] finds it; [env] is [work_child_env]. *)
