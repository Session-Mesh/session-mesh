(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


(** [POST /api/new] (server.py [api_new], [_chosen_launch]): a session
    started from the page's form. The checks run in the Python's order
    (folder, workspace roots, preset, options, name, account, managed
    profile, stored options) before [new_session]; the launch catalogue, the
    owner's stored options and the session start are effects. *)

type json = Yojson.Safe.t

module type ENV = sig
  val expand_user : string -> string
  (** [os.path.expanduser]. *)

  val is_dir : string -> bool
  val allows_cwd : string -> bool

  val agent_presets : unit -> string list
  (** The enabled presets ([AGENT_PRESETS]'s keys). *)

  val preset_command : string -> string option
  (** [PRESETS.get(kind)]: [None] for ["shell"] or an unknown kind. *)

  val resumable : unit -> string list
  (** [RESUMABLE_AGENT_PRESETS]. *)

  val agent_type : string -> string
  (** [launchplan.agent_type] of an enabled preset. *)

  val parse_launch_options : string -> json -> string list G7b_error.r
  (** [parse_launch_options(kind, body.get("options"))] (a missing value is [`Null]). *)

  val stored_options : string -> string list G7b_error.r
  val effective_launch : string -> string list -> string list -> string list G7b_error.r

  val new_uuid : unit -> string
  (** [str(uuid.uuid4())]. *)

  val new_session : extra:G7b_session.extra -> G7b_launch.start -> string G7b_error.r
  val record_recent_folder : string -> unit
  (** [_record_recent_folder]: logged, never fails the start. *)
end

val chosen_launch : new_uuid:(unit -> string) -> string -> string list -> string list * (string * string * string) option
(** [_chosen_launch]: a new Claude gets the conversation id the mesh
    chooses ([--session-id] with a UUIDv4), the others choose their own. *)

val managed_profile_ref : json -> bool
(** [_managed_profile_ref]. *)

val account_id : string -> bool
(** [ACCOUNT_ID_RE.fullmatch]. *)

val accounts_digest : json -> bool
(** [_accounts_digest]: 64 lowercase hex digits. *)

val account_unknown : string
val managed_profile_refused : string

module Make (E : ENV) : sig
  val api_new : body:string -> G7b_body.reply G7b_error.r
end
