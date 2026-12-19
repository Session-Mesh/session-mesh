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

    Pi transcript selection is checked against the selected profile by
    {!Restore_launch.selected_pi_transcript}. *)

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
  catalogue : (string * string list) list;  (** Registered clients' configured commands. *)
  getenv : string -> string option;
  process_env : (string * string) list;  (** [os.environ] *)
  preparations : Client_registry.preparations;
  platform : string option;  (** [work_command("mesh-platform")]: OpenCode's profile lock launcher *)
  log : string -> unit;
}

val launch_context_json : G5_aliases.Launch_context.t -> json
(** The context dict [_profile_launch_context] returns. *)

type t
type preparation

val create : deps -> t

val deps : t -> deps
val client_catalogue : deps -> Client_catalogue.t
val resume_argv : ?strict:bool -> deps -> json -> json option -> string list G7b_error.r
(** Select the declared client's account-aware recovery operation. *)

val new_session : t -> ?extra:G7b_session.extra -> G7b_launch.start -> string G7b_error.r
val new_session_before_send : t -> before_send:(unit -> unit G7b_error.r) -> G7b_launch.start -> string G7b_error.r
(** [new_session(...)]: what [POST /api/restore] and the History resume call. *)

val prepare_session : t -> G7b_launch.start -> preparation G7b_error.r
val new_prepared_session : preparation -> G7b_launch.start -> string G7b_error.r
(** Reuse one preparation only with its original launch/account binding. *)

val api_new : t -> record_folder:bool -> body:string -> G7b_body.reply G7b_error.r
(** [api_new]; [record_folder]: the owner's browser started it
    ([_record_recent_folder]). The launch settings and stored options are read
    at each call. *)

module Session_env (D : sig
  val d : deps
end) : sig
  include G7b_session.ENV with type context = json
  type resume_runtime
  val prepare_resume_runtime : known_agent:string -> context option -> resume_runtime G7b_error.r
  val resume_runtime_command : string -> resume_runtime -> string option -> string G7b_error.r
end
(** The launch effects {!create} gives [new_session]: also what a relaunch
    prepares before its stop ([_prepared_launch]) and its start command. *)

val prepare : deps -> known_agent:string -> ?require_lock:bool ->
  command:string -> cwd:string -> json option -> fresh:bool ->
  Client_preparation.prepared G7b_error.r

val stored_options : deps -> string -> string list G7b_error.r
(** [stored_options(kind)]: the owner's stored options of a preset ([[]] for
    another kind); 409 when the options file cannot be read. *)

val stored_of_options : Front_config.options -> string -> string list G7b_error.r
(** {!stored_options} on one reading of the options. *)

val uuid4 : unit -> string
(** [str(uuid.uuid4())]. *)

(** {1 For the adopt owner} *)

(** Workspace restrictions checked before preparing an adoption. Client launch
    operations use {!prepare_session}, with the resolved account context. *)
type adopt_effects = {
  allows_cwd : string -> bool;
  is_home_directory : string -> bool;
}

val adopt_effects : t -> adopt_effects
