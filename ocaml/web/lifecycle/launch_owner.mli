(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The launch owner of the front: [server.py]'s [new_session] and [api_new]
    ({!G7b_session.Make}, {!G7b_new.Make}) on real effects.

    {b Boundaries touched.} A launch starts a process through the PTY host,
    with the session token issued for its name and nonce
    ([sessiontoken.issue], {!Master_token.session_token_issue}), the account
    folders the accounts program names ([account_environment],
    [_profile_launch_context], [_managed_launch_context]), Codex hook trust
    ([_prepare_codex_hook_trust]) and the identity claim that decides which
    session may run a conversation ([respawn.claim_identity],
    [required=True]).

    {b Deviations.} [_selected_pi_transcript] is not ported: a Pi [--session]
    path is never admitted with a profile (409, fail closed). *)

type json = Yojson.Safe.t

type deps = {
  host : (module G7b_host.HOST);
  files : Listing_files.t;
  config_hub : Front_config.t;
  accounts : Launch_accounts.t;
  managed : G5_accounts_front.t;
  config_routes : Config_routes.t;
  master : Master_token.t;
  lh : Lh_types.config;
  catalogue : (Launch_agent.Preset.t * string list) list;  (** [launchplan.catalogue()] *)
  board_available : unit -> bool;  (** [agentmcp.board_available()] *)
  wake_dir : string;  (** [CLAUDE_WAKE_DIR] *)
  pi_extension : string;  (** [pi_mesh_wake.mjs] beside the installation *)
  getenv : string -> string option;
  process_env : (string * string) list;  (** [os.environ] *)
  opencode_cache : Lh_opencode.cache;
  platform : string option;  (** [work_command("mesh-platform")]: OpenCode's profile lock launcher *)
  log : string -> unit;
}

val launch_context_json : G5_aliases.Launch_context.t -> json
(** The context dict [_profile_launch_context] returns. *)

type t

val create : deps -> t

val deps : t -> deps

val new_session : t -> ?extra:G7b_session.extra -> G7b_launch.start -> string G7b_error.r
(** [new_session(...)]: what [POST /api/restore] and the History resume call. *)

val api_new : t -> record_folder:bool -> body:string -> G7b_body.reply G7b_error.r
(** [api_new]; [record_folder]: the owner's browser started it
    ([_record_recent_folder]). The launch settings and stored options are read
    at each call. *)

module Session_env (D : sig
  val d : deps
end) : G7b_session.ENV with type context = json
(** The launch effects {!create} gives [new_session]: also what a relaunch
    prepares before its stop ([_prepared_launch]) and its start command. *)

val opencode_command :
  deps -> ?require_lock:bool -> string -> cwd:string -> json option -> fresh:bool -> (string * string option) G7b_error.r
(** [_opencode_command(command, cwd, _profile_environ(context), fresh=fresh, require_v2=context is not None,
    profile=context, require_lock=require_lock)]: the line and its notice. *)

val stored_options : deps -> string -> string list G7b_error.r
(** [stored_options(kind)]: the owner's stored options of a preset ([[]] for
    another kind); 409 when the options file cannot be read. *)

val stored_of_options : Front_config.options -> string -> string list G7b_error.r
(** {!stored_options} on one reading of the options. *)

val uuid4 : unit -> string
(** [str(uuid.uuid4())]. *)

(** {1 For the adopt owner} *)

(** What [resume_target] asks of the launch path, with no account context
    (server.py calls these helpers without one): [LAUNCH_SETTINGS.allows_cwd],
    [_is_home_directory], [_opencode_command(command, cwd)], [_pi_runtime()],
    [_prepare_vibe]. *)
type adopt_effects = {
  allows_cwd : string -> bool;
  is_home_directory : string -> bool;
  opencode_command : string -> cwd:string -> (string * string option) G7b_error.r;
  pi_runtime : unit -> json G7b_error.r;
  prepare_vibe : string -> cwd:string -> G7b_launch.vibe G7b_error.r;
}

val adopt_effects : t -> adopt_effects
