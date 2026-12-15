(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type declaration = (module Client_intf.CLIENT)
type t

type preparations
val preparations : t -> Client_preparation.runtime -> preparations
val preparation : preparations -> string -> Client_preparation.runner option
val activation : preparations -> string -> Client_preparation.activator option
val executable : preparations -> string -> Client_executable.operations option
val session_cleanup : preparations -> string -> nonce:string -> (unit -> unit) option
type resume_runtime
val resume_runtime : preparations -> string ->
  ((string * string) list -> resume_runtime G7b_error.r) option
val resume_command : resume_runtime -> command:string -> session_dir:string option -> string G7b_error.r

type signals
type _ signal_request =
  | Send : Mesh_agent_wake.request -> Client_delivery.outcome signal_request
  | Target : Client_delivery.target_facts -> Client_delivery.enrichment signal_request
  | Observe : Client_delivery.observation -> unit signal_request
  | Inbox_read : { name : string; created : float } -> unit signal_request
  | Unconfirmed : (string * float) list signal_request
  | Sweep : unit signal_request
  | Next_expiry : float option signal_request
  | Close : unit signal_request
  | Connect : Mesh_mail_ids.Identity.t ->
      (Client_delivery.stream, Client_delivery.stream_refusal) result signal_request
  | Acknowledge : Mesh_mail_ids.Identity.t * Mesh_mail_ids.Hex32.t -> bool signal_request

val signals : t -> Client_delivery.runtime -> signals
(** Each instance packs its own driver module and private state. *)
val signal_call : signals -> name:string -> 'a signal_request -> 'a option
val signal_broadcast : signals -> unit signal_request -> unit
val signal_unconfirmed : signals -> (string * float) list
val signal_next_expiry : signals -> float option

val create : ?required:string list -> declaration list -> t
(** Reject duplicates, invalid names and missing required declarations.
    Builtin clients are required by default; additional declarations are open. *)
val declarations : t -> declaration list
val known : t -> string -> bool
(** Pure declaration membership, not discovered identity or account/input authority. *)
val notice_message : t -> code:string -> string option
(** Pure lookup of a uniquely owned observation notice's i18n key. No runtime
    initialization, discovered foreground or action permission is implied. *)
val client_capabilities : t -> Yojson.Safe.t
(** Pure presentation catalogue; never initializes client runtime state or grants input authority. *)
val history_capability : t -> name:string -> Mesh_agentcap.status option
(** The existing Entry History capability; unknown names are not declarations. *)
val manual_resume_argv : t -> name:string -> sid:string -> Client_command.t option
(** Instantiate a pure display template. Not a runtime resume or SID authorization. *)

val policy : t -> known_agent:string -> G7b_launch.client_policy
val classify : t -> Mesh_agent_round.t -> Mesh_agent_round.process -> string option
(** First matching declaration, in registration order. Uses the round's shared
    command-line cache; custom clients need no legacy enumeration member. *)
val find : t -> Launch_agent.Agent.t -> declaration
val named : t -> string -> declaration option
val host : t -> Mesh_pty_support.Mesh_pty_client_policy.t
(** Compile trusted client policy for injection into the lower PTY host. *)
val profile_policy : t -> known_agent:string -> G7b_launch.profile_policy option
val profile_restart_refusal : t -> known_agent:string -> native:bool -> string option
val profile_policies : t -> (string * G7b_launch.profile_policy) list
val settings_available : t -> known_agent:string -> bool
val configuration_conversation_required : t -> known_agent:string -> bool
val idle_refusal : t -> known_agent:string -> string option
val looks_idle_json : t -> wall:(unit -> float) -> known_agent:string -> Yojson.Safe.t -> bool G7b_error.r
val adoption_refusal : t -> known_agent:string -> Yojson.Safe.t -> string option
val managed_launch_supported : t -> known_agent:string -> bool
val conversation_id_valid : t -> known_agent:string -> string -> bool
val choose_session : t -> known_agent:string -> new_uuid:(unit -> string) -> string list ->
  string list * (string * string * string) option
val managed_reference : t -> preset:string -> Yojson.Safe.t -> bool
val named_preset : t -> string -> declaration option
val preset : t -> Launch_agent.Preset.t -> declaration

type instance
type view
val instantiate : declaration -> Client_intf.environment -> instance
val name : instance -> string
val view : instance -> Mesh_agent_round.t -> view
val describe : ?claude_profile:(int -> (string * string) option) -> view -> pid:int -> Mesh_agent.fields
val flush : instance -> unit
(** An instance and a view each existentially retain their owning module and
    matching private state. No unchecked coercion or untyped cache is used. *)
