(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The account aliases' login folders that [/view] refuses, kept current as
    [server.py]'s [refresh_document_account_protection] keeps them: before a
    document is described or served, the declared aliases are read again when
    their files changed ([_accounts_signature]), by the same program
    ([mesh-platform accounts list <conf>/accounts.json]), checked as
    [_refresh_declared_accounts] checks them ({!G5_aliases.declared_of_answer}),
    and every folder declared now or before is given to the view policy.

    {b Reader of [accounts-protected.json].} [server.py] writes the history of
    protected folders and keeps running while the front serves documents; the
    front never writes it. Each refresh merges what the file holds now, the
    folders this process protected before, and the folders declared now
    ({!G5_aliases.merge_protected}): the front protects at least what
    [server.py] protects, never less. *)

type t

type program_answer =
  | Helper_unavailable
      (** No program, it could not start, or no answer within 10 s
          ([AccountsUnavailable] with code [helper-unavailable]). *)
  | Answered of { code : int; output : string }

val create :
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
*)

val refresh : t -> (unit, [ `Protection_unavailable ]) result
(** [refresh_document_account_protection]: the aliases read again when their
    files changed since the last refresh (always, the first time), the
    protected folders given to [apply]. {b post} [Error] (the 503 "Protected
    folder unavailable") in the native profile mode ([backend-profiles.json]
    or [backend-profiles.migrated] in the configuration folder) when the
    aliases were not read whole. Refreshes run one at a time. *)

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
