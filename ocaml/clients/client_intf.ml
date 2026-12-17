(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** A complete client declaration. Parsing, storage and OS libraries remain
    implementation kernels; consumers select a declaration, not a kind switch.
    Module abstract types preserve the relationship between a client's cached
    observation state and its per-round view. *)
type environment = Client_delivery.environment = {
  home : string;
  cache_dir : string option;
  getenv : string -> string option;
}

type resume_error = Unsupported_resume of string | Invalid_resume_command
                  | Resume_error of Launch_resume.error
type settings_error = Unsupported_settings of string | Settings_error of string
type launch_error = Invalid_command | Unknown_preset of string

type recovery_text = { menu : string; mobile : string; replaced : string; restored : string }
type scroll_recovery = No_recovery | Raw_scrollback_on of recovery_text | Fullscreen_mouse of recovery_text
type newline = Ordinary | Line_feed
(** Display-only argv words: not a runtime resume request or authorization. *)
type manual_argument = Literal of string | Conversation | Prefixed_conversation of string

module type CLIENT = sig
  val agent : Launch_agent.Agent.t option
  (** Compatibility binding for builtin kernels, not the registry key. New
      declarations need no addition to a closed legacy agent enumeration. *)
  val name : string
  val presets : string list

  module Preparation : Client_preparation.S
  module Conversation : Client_conversation.S
  module Resume_runtime : Client_resume_runtime.S
  module Executable : Client_executable.S
  module Activity : Client_activity.S
  module Account : Client_account.S
  module Host : Client_host.S

  module Entry : sig
    val owner_mailbox : bool
    (** Owner-pane presentation offer only; not live identity, mail permission,
        input authority, readiness or reception. *)
    val matches : Mesh_agent_round.t -> Mesh_agent_round.process -> bool
    val arguments : string list -> string list option
    val capability : Mesh_agentcap.feature -> Mesh_agentcap.status
  end

  module Launch : sig
    val policy : G7b_launch.client_policy
    val choose_session : new_uuid:(unit -> string) -> string list ->
      string list * (string * string) option
    val build : Launch_install.t -> preset:string ->
      (Client_command.t, launch_error) result
    val refusal : preset:string -> string list -> string option
    val inject : Launch_install.t -> string list ->
      (string list, Launch_inject.error) result
    val servers : Launch_install.t -> Launch_install.server list
  end

  module Resume : sig
    val manual_resume : manual_argument list option
    (** Pure manual copy command template; never prepares a runtime or reads settings. *)
    val valid_id : string -> bool
    val adoption_refusal : Yojson.Safe.t -> string option
    val argv : Launch_install.t -> Launch_fs.t -> string list ->
      Launch_argv.conversation -> (Client_command.t, resume_error) result
    val restore : ?strict:bool -> install:Launch_install.t -> fs:Launch_fs.t ->
      environ:(string * string) list -> home:string -> Yojson.Safe.t ->
      Yojson.Safe.t option -> string list G7b_error.r
    (** Account-aware recovery of a saved observation, retaining the existing
        validation and error classes at this protocol boundary. *)
  end

  module Observation : sig
    val notices : (string * string) list
    (** Pure owned notice codes and their i18n message keys. Presentation only;
        a startup notice needs no discovered foreground or action authority. *)
    type t
    type view
    val create : environment -> t
    val view : t -> Mesh_agent_round.t -> view
    val describe : ?claude_profile:(int -> (string * string) option) -> t -> view -> pid:int -> Mesh_agent.fields
    val flush : t -> unit
    val route : address:string -> pid:int -> process_start:string -> Client_opencode_route.route option
  end

  module Inspection : sig
    val adapter : Mesh_agent_roots.t -> (Mesh_agent.adapter, string) result
    (** The versioned mesh-sessions inspection protocol is distinct from the
        front's legacy observation reader. Unsupported is explicit, never an
        empty successful observation. *)
  end

  module History : sig
    val identity_from_cwd : bool
    type state
    type entry
    val initial : unit -> state
    val export : state -> Yojson.Safe.t
    val feed_line : state -> Yojson.Safe.t -> unit
    val parse : rand:(unit -> int) -> string -> entry option -> entry option
    val stat_stamp : string -> (int * int) option
    val size : path:string -> sid:string option -> int
    val detail : Mesh_history_index.t -> string -> Yojson.Safe.t option
    val find : Mesh_history_index.t -> string ->
      (string * state) option
    val newest : Mesh_history_index.t -> cwd:string -> since:float ->
      exclude:string list -> string option
    val delete : Mesh_history_index.t -> string ->
      (unit, Mesh_history_index.delete_error) result
    val holders : Mesh_history_index.t -> string -> string list
    val account_detail : Mesh_history_index.t -> string -> root:string ->
      (string * string) option
  end

  module Events : sig
    val state_hooks : Launch_install.t -> (string * string option) list
    val project_hooks : Launch_install.t -> Launch_install.hook list
    val timeout : Launch_install.t -> Launch_json.t option
  end

  module Settings : sig
    val available : bool
    val option_groups : saved:bool -> string list ->
      (string list list * string list, settings_error) result
    val effort_choices : string list
    val inspect : string list list ->
      (string option * string option, settings_error) result
    val apply : model:string option -> effort:string option -> string list list ->
      (string list, settings_error) result
  end

  module Signal : Client_delivery.S

  module Terminal : sig
    val newline : newline
    val scroll_recovery : scroll_recovery
    val typed_notice : bool
    (** A qualified idle-gated fallback exists; not a claim that the terminal
        is currently ready or that a native submission may be replayed. *)
  end
end
