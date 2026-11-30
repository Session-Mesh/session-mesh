(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner's configuration routes ([api_config_elevate], [..._revoke],
    [api_config_launch], [api_config_launch_options] of server.py): the owner
    check, the elevation window, the bounded JSON body and the order of the
    checks around the write of the launch settings.

    The clock ([now], a monotonic reading), the nonce source, the write lock and
    the writes themselves are values the caller passes: nothing here reads the
    system. *)

type tree = Yojson.Safe.t

(** {1 Owner} *)

(** [_require_owner_cookie] passed: no [Authorization] header at all and the
    owner cookie. Only {!admit} builds one. *)
module Owner : sig
  type t

  val admit :
    has_authorization:bool -> has_cookie:bool -> (t, G5_http.reply) result
  (** 401 in both refusals. *)
end

(** {1 Bounded JSON object} *)

type body_request = {
  has_query : bool;
  content_type : string option;  (** The raw header. *)
  content_length : int option;
  read : limit:int -> string;
      (** The body, at most [limit] bytes (the caller reads [limit + 1]). *)
}

val bounded_json_object :
  body_request -> limit:int -> ((string * tree) list, G5_http.reply) result
(** [_bounded_json_object]: a query is 400; a content type other than
    [application/json] is 415; a declared or read size over [limit] is 413; text
    that is not UTF-8, not JSON or not an object is 400
    ["JSON object expected"]. Repeated keys keep the last value, as
    [json.loads]. *)

(** {1 Elevation window} *)

(** The owner cookie's hash ([_owner_binding]): an elevation dies with the
    cookie it was granted to. *)
module Binding : sig
  type t

  val of_cookie_value : string -> t
  (** SHA-256, in hex. *)
end

val elevation_cookie : string
(** ["mesh_elev"]. *)

val elevation_seconds : int
(** 600. *)

(** The elevation state: nonce to (expiry, binding), and the failures of the
    last five minutes. One per server; the caller serialises access, as Python's
    event loop does. *)
module Elevation : sig
  type t

  val create : unit -> t

  val seconds_left :
    t -> now:float -> binding:Binding.t -> cookie:string option -> int
  (** [elevation_seconds_left]: expired entries are dropped; 0 when the cookie
      names no entry or the entry belongs to another owner cookie. *)

  type active
  (** Proof that an elevation was active when {!require} ran. *)

  val require :
    t ->
    now:float ->
    binding:Binding.t ->
    cookie:string option ->
    (active, G5_http.reply) result
  (** 403 [{"error": "elevation-required"}] when no elevation is active. *)

  val elevate :
    t ->
    Owner.t ->
    now:float ->
    binding:Binding.t ->
    secret:string ->
    new_nonce:(unit -> string) ->
    https:bool ->
    body:(string * tree) list ->
    G5_http.reply
  (** [api_config_elevate] after its body was read: exactly one field, [token]
      (400 ["Invalid fields"]); the rate limit before the comparison (429, five
      failures in 300 s, [retry_after] and [Retry-After]); a wrong or non-string
      token is 403 [wrong-token] and counts as a failure; a good one clears the
      failures and grants 600 s with a fresh nonce in an [HttpOnly],
      [SameSite=Strict] cookie on [/api/config] ([Secure] when [https]). *)

  val revoke :
    t ->
    Owner.t ->
    cookie:string option ->
    body:(string * tree) list ->
    G5_http.reply
  (** [api_config_elevate_revoke]: any field is 400; the entry is dropped and
      the cookie deleted. *)
end

(** {1 Launch settings} *)

(** What a write of the launch settings, the agent options or the runner
    settings gave ([launchsettings.write_*]). [Conflict] is a [ConflictError],
    [Invalid] an [InvalidLaunchSettings], [Unwritable] an [OSError]. A failure a
    route does not catch (an [OSError] on the launch route, a conflict on the
    runner settings) is the 500 of an unhandled error, as in Python. *)
type write_failure =
  | Conflict of { code : string; message : string }
  | Invalid of string
  | Unwritable of string  (** [OSError.strerror], or its text. *)

type 'a write = ('a, write_failure) result

type launch_deps = {
  lock : (unit -> G5_http.reply) -> G5_http.reply;  (** [LAUNCH_WRITE_LOCK]. *)
  elevation : unit -> (Elevation.active, G5_http.reply) result;
  body : limit:int -> ((string * tree) list, G5_http.reply) result;
  write_launch :
    revision:string -> enabled_agents:tree -> workspace_roots:tree -> unit write;
      (** [write_update] then [apply_launch_settings]. *)
  write_runner : tree -> tree write;
      (** [write_runner_settings]: the values written. *)
  runner_projection : tree -> tree;  (** [runner_settings_projection]. *)
  launch_projection : unit -> tree;
  launch_revision : unit -> string option;
  options_revision : unit -> string;  (** [AGENT_OPTIONS_REVISION or ""]. *)
  write_options :
    revision:string option -> changes:(string * string list) list -> unit write;
}

type option_rules = {
  known_agents : string list;
  parse_options : kind:string -> tree -> (string list, G5_http.reply) result;
  refusal : kind:string -> string list -> string option;
}
(** The rules the owner's options are checked with ([parse_launch_options],
    [launchplan.refusal], [launchsettings.KNOWN_AGENTS]): ported with the launch
    libraries, not here. *)

val config_body_max : int
(** 32768. *)

val elevation_body_max : int
(** 4096. *)

val launch : launch_deps -> Owner.t -> G5_http.reply
(** [api_config_launch]: the elevation is asked before the body is read and
    again under the lock. A body of the single field [settings] is the runner
    settings; otherwise exactly [revision] (a string), [enabled_agents] and
    [workspace_roots]. *)

val launch_options : launch_deps -> option_rules -> Owner.t -> G5_http.reply
(** [api_config_launch_options]: exactly [revision] (a string) and
    [agent_options]; the options are checked before the lock; an empty revision
    means none. *)

val agent_option_changes :
  option_rules -> tree -> ((string * string list) list, G5_http.reply) result
(** [_agent_option_changes]. *)
