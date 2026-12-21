(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Environment keys never cache process state. Callers keep startup values. *)
type 'a key
val read : ?getenv:(string -> string option) -> 'a key -> 'a
val queue_max : int
val queue_limit : int key
val queue_timeout : float key
val queue_wake : bool key
val observation_runtime :
  ?getenv:(string -> string option) -> unit -> (string * string) option
val history_helper : string option key
type lifeline = Absent | Invalid | Pipe of int * int * int
val conversation_lifeline : lifeline key
val history_command : string option key
val history_disabled : bool key

(** Fresh process environment for child process inheritance. *)
val snapshot : unit -> string array

val home : string option key
val wl_home : string option key
val wl_host : string option key
val wl_now : string option key
val wl_agent : string option key
val wl_session : string option key
val claude_session : string option key
val opencode_session : string option key
val wl_timeout_default : float
val normalize_wl_timeout : float -> float
val wl_timeout : float key
val mesh_session : string option key
val work_debug : bool key
val claude_code : string option key
val claude_entrypoint : string option key
val codex_thread : string option key
val work_registration : string option key
val tracker_only : ?getenv:(string -> string option) -> string -> string option
val session_token : string option key
val name : 'a key -> string
val conf_dir : string option key
val xdg_data_home : string option key
val trace_journal : string option key
val port : string option key
val notes_url : string option key
val notes_token_file : string option key
val cache_dir : string option key
val update_notice : string option key
val update_check : bool key
val update_debug : bool key
val update_source : ?getenv:(string -> string option) -> string -> string option
val trace_plugin : string option key
val history_db : string option key
val home_source : string -> string option
val directory_source : string -> string option
val logout_source : string -> string option
val cli_path_source : ?getenv:(string -> string option) -> string -> string option
val session_name_source : string -> string option
val event_debug : bool key
val event_source : ?getenv:(string -> string option) -> string -> string option
val runtime_source : string -> string option
val runtime_dir : string option key
val xdg_runtime_dir : string option key
val agent_stop_grace : float key
val documentation : unit -> string

val pty_agent_uid : string option key
val pty_observe_basename : string option key
val human_lease_grace : float key
val shell : string option key
val pty_inherited : string option key list

val path : string option key
val history_source : ?getenv:(string -> string option) -> string -> string option

val grace_of_env : string option -> float * string option
val history_resume_grace : (float * string option) key
val artifacts_command : string option key
val board_command : string option key
val executable_source : ?getenv:(string -> string option) -> string -> string option
val resume_source : ?getenv:(string -> string option) -> string -> string option
val artifact_env : ?getenv:(string -> string option) -> for_work:bool -> unit -> (string * string) list
val carry_source : ?getenv:(string -> string option) -> string -> string option
val image_source : ?getenv:(string -> string option) -> string -> string option
val launch_source : ?getenv:(string -> string option) -> string -> string option
val project_hooks_enabled : ?getenv:(string -> string option) ->
  normalize:(string -> string option) -> string -> bool
val lifecycle_source : ?getenv:(string -> string option) -> string -> string option

type front = Listen | Listing | Push | Forge | Dictation | Work | Config | Report
           | Profile | View | Flow | Wake | Discovery | Files | Local_extension

val front_source : ?getenv:(string -> string option) -> front -> string -> string option
val local_client_id : string option key
