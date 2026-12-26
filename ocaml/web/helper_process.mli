(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A helper program run for one answer, as [server.py] runs
    [mesh-platform accounts] and [mesh-profile]: a closed argument list, a given
    environment, standard error discarded, a deadline. *)

(** How much of the standard output is the answer. *)
type output =
  | Whole
      (** [proc.communicate()]: everything until the end of output, then the
          exit ([_accounts_program]). *)
  | Bounded of { limit : int }
      (** All output, stopping the helper if the byte limit is exceeded. *)
  | First_line of { limit : int }
      (** [proc.stdout.readline()] next to [proc.wait()]: the first line with
          its newline (or what came before the end), refused when its text
          before the newline is longer than [limit] (asyncio's [ValueError]);
          the program's process group is killed afterwards, whatever its state
          ([_run_private_helper]). *)

type outcome =
  | Exited of { code : int; output : string }
      (** [code]: the exit status, or minus the signal ([returncode]). *)
  | No_answer
      (** It could not start, the deadline passed, or the line was over the
          limit: [OSError], [TimeoutError], [ValueError]. *)

val run :
  mgr:_ Eio_unix.Process.mgr ->
  clock:_ Eio.Time.clock ->
  env:(string * string) list ->
  executable:string ->
  args:string list ->
  stdin:string option ->
  timeout:float ->
  output ->
  outcome
(** [args] after the program's name. [stdin]: [None] gives the program
    [/dev/null]; [Some] writes the bytes then closes its input. With
    [First_line] the program gets its own process group ([start_new_session]).
    {b post} the program has been killed when it had not exited. *)

module For_testing : sig
  type event = Reading | Await_exit | Timed_out

  val observe_whole : (event -> unit) -> (unit -> 'a) -> 'a
  (** Observe a [Whole] call in the current fiber. [Timed_out] refers to the
      shared response and exit deadline, never to cleanup. *)
end
