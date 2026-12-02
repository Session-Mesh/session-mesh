(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The launch's account effects of [server.py] on the front: the program
    [mesh-platform accounts] run as [_accounts_program] runs it (its JSON answer,
    a refusal as [AccountsUnavailable] with its code), and the checks of
    {!G5_aliases} on its answers: [declared_accounts], [account_environment],
    [_profile_launch_context]. The declared aliases are the view's cache
    ({!View_accounts}), refreshed as [declared_accounts] refreshes it. *)

type t

val create :
  mgr:_ Eio_unix.Process.mgr ->
  clock:_ Eio.Time.clock ->
  command:string option ->
  env:(string * string) list ->
  conf_dir:string ->
  view:View_accounts.t ->
  t
(** [command]: [work_command("mesh-platform")]; [env]: [work_child_env()]. *)

type unavailable = { message : string; code : string option }
(** [AccountsUnavailable]: [code] ["helper-unavailable"] when the program is
    missing, could not start or did not answer within the deadline. *)

type runner

val runner :
  mgr:_ Eio_unix.Process.mgr -> clock:_ Eio.Time.clock -> command:string option -> env:(string * string) list -> runner
(** [mesh-platform accounts ARGS] run for one whole answer. *)

val run_program : runner -> ?stdin:string -> ?timeout:float -> string list -> (Yojson.Safe.t, unavailable) result
(** {!program} on a runner alone. *)

val program : t -> ?stdin:string -> ?timeout:float -> string list -> (Yojson.Safe.t, unavailable) result
(** [_accounts_program(args)]: the answer when the program exits 0 with a
    JSON object; otherwise its [error] and [code]. Blocks the fiber only. *)

val declared : t -> G5_aliases.Alias.t list
(** [declared_accounts()]: the aliases after a refresh of the cache. *)

val native_profile_mode : t -> bool

val account_environment :
  t -> account:string option -> agent:string option -> Yojson.Safe.t G7b_error.r
(** [account_environment(account, agent)]: [{VAR: folder}], [{}] for the
    default account; the 400s of Python. *)

val profile_launch_context :
  t ->
  account:string option ->
  agent:string option ->
  expected_revision:string option ->
  G5_aliases.Launch_context.t option G7b_error.r
(** [_profile_launch_context(account, agent, expected_revision)]. *)
