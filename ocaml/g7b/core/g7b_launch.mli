(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Values shared by the lifecycle libraries: a prepared Vibe launch, the
    legacy-switch phase, and the start request that every way to start a
    session ends in ([new_session]). *)

type vibe = { vibe_command : string; hooks : string option }
(** [VibeLaunch]: a Vibe command ready to start, with its hooks directory. *)

(** The phase of a legacy account switch ([_LEGACY_SWITCH_PHASE]): its marker
    is held from before the source stops until its outcome is known.
    [effect_started] says whether an irreversible host effect may have
    happened, which decides whether the marker is released. *)
module Phase : sig
  type t

  val make : check:(unit -> unit G7b_error.r) -> t
  (** [check] is [_legacy_verify_directory] on the held configuration
      directory. *)

  val effect_started : t -> bool
  val set_effect_started : t -> bool -> unit
end

val check_active : Phase.t option -> unit G7b_error.r
(** [_legacy_check_active]: a changed configuration directory is a 409. *)

(** A request to start a session ([new_session]'s arguments). *)
type start = {
  base : string;
  cwd : string;
  command : string option;
  agent : string option;
  known_agent : string option;
  keep : int;
  notice : string option;
  vibe : vibe option;
  exact : bool;
  nonce : string option;
  conversation : (string * string * string) option;  (** (agent, id, evidence) *)
  account : string option;
  account_env : Yojson.Safe.t option;
  account_revision : string option;
  default_context_revision : string option;
  fresh : bool;
  standby_phase : Phase.t option;
}

val start : base:string -> cwd:string -> start
(** The defaults of [new_session]: keep 32, nothing else. *)

val start_to_json : start -> Yojson.Safe.t
(** What the differential vectors compare (the phase as a flag). *)

val in_place_agents : string list
(** [IN_PLACE_AGENTS]. *)

val gemini_in_home : string
val outside_workspace_roots : string
val name_taken : string
val default_account : string
(** ["default"]. *)
