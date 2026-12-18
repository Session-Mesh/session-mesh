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

type hooks = { id : string option }
type prepared = { command : string; notice : string option option; hooks : hooks option }
(** Client-independent launch preparation result. A lifecycle orchestrator can
    retain this result without depending on client implementations.
    [notice = None] preserves the previous notice; [Some None] clears it. *)
(** [VibeLaunch]: a Vibe command ready to start, with its hooks directory. *)

type native_protocol = Direct | Prepared_resume | Receipt_report
type profile_mode =
  | Configuration_profile of { folder_key : string; environment_key : string }
  | Prepared_profile of { relaunch_capability : string }
  | Receipt_profile
type profile_policy = { backend : string; label : string; mode : profile_mode }
type preparation_context = Prepare_source | Prepare_target
type in_place = Never | Always | Native_only
type client_policy = {
  native_protocol : native_protocol;
  preparation_context : preparation_context;
  in_place : in_place;
  home_refusal : string option;
  fresh_on_new_session : bool;
}
val default_client_policy : client_policy
(** Client-selected ordering and protocol, without process-start authority. *)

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
  startup_arguments : string list;
      (** Native CLI arguments added after all backend launch preparation. *)
}

val start : base:string -> cwd:string -> start
(** The defaults of [new_session]: keep 32, nothing else. *)

val startup_command : env_slots:int -> string -> string list -> (string * (string * string) list) G7b_error.r
(** Add quoted native CLI arguments to a launch command. With arguments, the PTY
    receives a short single-line launcher and the command travels in [env_slots]
    available spawn environment entries. The launcher unsets them before exec.
    With no arguments the command is passed through unchanged. *)

val start_to_json : start -> Yojson.Safe.t
(** What the differential vectors compare (the phase as a flag). *)

val gemini_in_home : string
val outside_workspace_roots : string
val name_taken : string
val default_account : string
(** ["default"]. *)
