(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The session-action routes of server.py: an agent's request
    ([api_session_action_request]), the owner's claim and decision, the
    owner's explicit fence recovery, and the operator's account switch with
    its status. The request store ([sessionrequests]), the scheduling of an
    approved action, the profile helper and the authentication checks are
    effects; every check of the handlers is here, in the Python's order. *)

type json = Yojson.Safe.t

(** An HTTP request as the handlers read it. [query] keeps every pair, in
    order ([request.query] is a multidict). *)
type request = {
  meth : string;
  query : (string * string) list;
  headers : (string * string) list;  (** Names compared without case. *)
  body : string;
  match_info : (string * string) list;
}

val header : request -> string -> string option
val content_type : request -> string
(** aiohttp's [request.content_type]: the media type of [Content-Type],
    lowercased, without parameters; [application/octet-stream] without one. *)

val accounts_unique_object : string -> json option
(** [json.loads(text, object_pairs_hook=_accounts_unique_keys)]: [None] when
    the text is not JSON or an object at any depth repeats a name (the shared
    decoder keeps the last value; this refuses, as the Python). *)

(** {1 Fence recovery evidence} *)

type unchecked
type matched

(** The fence evidence saved before a native switch's acquisition, read
    back from disk: [matched] once its shape, its request and its exact
    terminal ([list_bound]) were checked. Only {!Make.recover_fence} makes a
    [matched] one. *)
module Evidence : sig
  type 'state t

  val of_json : json -> unchecked t
  val to_json : _ t -> json
end

(** That a matched fence's release was acknowledged: what deleting its
    evidence files requires. *)
module Released : sig
  type t
end

module type ENV = sig
  include G7b_switch.ENV

  type owner
  (** The front's proof that the caller is the owner's browser (the route
      table's owner class). *)

  type agent
  (** The proof that the caller is the agent of a live session
      ([_agent_mail_context]), with that session's identity. *)

  type claim
  (** A claim [Requests.claim] answered: the lease an operator decision needs. *)

  val agent_context : request -> (agent * json) G7b_error.r
  (** [_agent_mail_context]: 403 for a token that is not an agent session's. *)

  val owner_cookie : request -> owner G7b_error.r
  (** [_require_owner_cookie]: 401 with any [Authorization] header or without
      the owner cookie. *)

  val same_origin : request -> bool
  val control_status : json -> json G7b_error.r  (** [_session_control_status] *)

  val create :
    source:json ->
    json ->
    current_account:string option ->
    conversation:json option ->
    switch_binding:json option ->
    unique_active_switch:bool ->
    (json, string) result G7b_error.r
  (** [Requests.create]; [Error] is its [ValueError]. *)

  val own : string -> json -> json option G7b_error.r
  val approve_operator_restart : json -> (json, string) result G7b_error.r
  val status : string -> json option G7b_error.r
  val existing_decision : string -> approve:bool -> claim_nonce:string -> json option G7b_error.r

  val decide :
    string ->
    approve:bool ->
    claim_nonce:string ->
    approved_options:string list option ->
    options_revision:json ->
    ((json, [ `Missing | `Lease_lost | `Conflict | `Invalid ]) result, string) result G7b_error.r

  val claim : string -> tab_nonce:string -> claim_nonce:string option -> (claim option, string) result G7b_error.r
  val claim_json : claim -> json

  val decide_claimed : string -> claim -> (json option, string) result G7b_error.r
  (** [decide(id, True, claim["claim_nonce"])]: only with a claim. *)

  val new_token : unit -> string  (** [secrets.token_hex(16)] *)

  val launch_options : unit -> string * (string -> string list G7b_error.r)
  (** [AGENT_OPTIONS_REVISION or ""] and [stored_options] of that same reading
      of the options ([_decide] reads both with no await between them: the
      revision the owner approved names the tokens stored) *)

  val schedule : string -> unit  (** [_schedule_session_action] *)

  val run_scheduled : string -> json G7b_error.r
  (** [await asyncio.shield(_schedule_session_action(...))]. *)

  val task_running : string -> bool
  val task_running_hashed : string -> bool  (** a task whose id's SHA-256 is this hex *)

  val with_recovery_lock : (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  (** [async with session_action_recovery_lock] around [asyncio.shield] of the
      recovery task, as [api_session_action_recover_fence]: the body runs to its
      end under the lock even when the caller is cancelled (a browser that
      disconnects after the host released the fence still gets the evidence
      deleted), and only then does the caller see its cancellation. A
      connected caller gets the body's result. The adapter provides this
      shield; the vectors, which cancel effects and never the caller, do not
      exercise it. *)

  val read_bounded : string -> (string, [ `Missing | `Error ]) result G7b_error.r
  (** [fsutil.read_bounded(path, 4096)]: [`Missing] for [FileNotFoundError],
      [`Error] for another [OSError]. *)

  val unlink : Released.t -> string -> unit G7b_error.r
  val proc_start : json -> json G7b_error.r
  val profiles_list : unit -> json option G7b_error.r

  val assert_target_gone : json option -> unit G7b_error.r
  (** [_assert_opencode_recovery_target_gone]; its failures are [Crash] or
      [Os_error] (caught by the route). *)

  val recover_opencode_checkpoint : json option -> json -> unit G7b_error.r
  val sleep : float -> unit G7b_error.r
end

val public : json -> json
(** [Requests.public]. *)

module Make (E : ENV) : sig
  val request : request -> G7b_body.reply G7b_error.r
  (** GET and POST [/api/session-actions] (an agent's). *)

  val decision : E.owner -> request -> G7b_body.reply G7b_error.r
  val claim : E.owner -> request -> G7b_body.reply G7b_error.r

  val recover_fence : E.owner -> request -> G7b_body.reply G7b_error.r
  (** [api_session_action_recover_fence]: the evidence read, matched, the
      fence released, then its files deleted. *)

  val operator_switch : request -> G7b_body.reply G7b_error.r
  val operator_restart : request -> G7b_body.reply G7b_error.r
  val operator_switch_status : request -> G7b_body.reply G7b_error.r
end
