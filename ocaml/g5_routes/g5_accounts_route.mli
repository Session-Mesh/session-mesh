(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner's account routes ([api_accounts], [_profile_envelope], the
    managed-launch and provision-capabilities replies of server.py): the checks
    on the request, the closed set of operations the helper may be asked, and
    the validation of the helper's envelope before anything is relayed.

    Nothing here runs the helper: {!handle} takes the run as a function. The
    owner cookie, the same-origin test and the busy counter's owner are the
    caller's facts ({!request}). *)

type tree = Yojson.Safe.t

(** {1 Operations} *)

(** The eleven [ACCOUNTS_ROUTES] operations. *)
module Op : sig
  type t =
    | Profiles_list
    | Profiles_create
    | Profiles_provision
    | Provision_inspect
    | Provision_acknowledge
    | Provision_receipts
    | Provision_forget_receipt
    | Consent_get
    | Consent_set_global
    | Consent_set_pair
    | Consent_remove_pair
    | Consent_reset

  val of_path : string -> t option
  (** [ACCOUNTS_ROUTES[path]]. *)

  val name : t -> string
  (** The helper's operation name, e.g. ["profiles.list"]. *)

  val all : t list
end

(** What the helper may be asked, by authority ([_profile_run]): a request for
    another operation under an authority is not representable. *)
module Invocation : sig
  type managed_ref = private {
    id : G5_ids.Profile_id.t;
    context_revision : G5_ids.Digest.t;
  }
  (** [_managed_profile_ref]: a Codex profile and its context digest. *)

  val managed_ref : tree -> managed_ref option

  type t =
    | Accounts of Op.t * string  (** [--http OP], the validated body. *)
    | Provision_capabilities
        (** [config]: [--http profiles.provision-capabilities], [{}]. *)
    | Operator_switch_list  (** [--http profiles.list], [{}]. *)
    | Managed_launch of managed_ref  (** The private resolver. *)

  val argv : t -> string list
  (** The helper's arguments after its path. *)

  val stdin : t -> string
  (** The request bytes ([json.dumps] for the managed launch). *)

  val operation : t -> string
end

(** {1 The request} *)

type meth =
  | Get
  | Post
  | Other_method
      (** HEAD is read as [Get] by aiohttp's routes; any other method is not a
          POST. *)

val route : meth -> string -> (Op.t, G5_http.reply) result
(** The router's table: the operation of a path for a method, [404] for an
    unknown path and [405] for a known path under a method it is not
    registered for (a POST-only path under GET, a GET path under POST, any
    other method). A dispatcher resolves the operation here, before {!handle}
    runs; [handle] itself, like the Python handler, does not look at the
    method of a request it was given. *)

type request = {
  meth : meth;
  has_authorization : bool;  (** Any [Authorization] header, even empty. *)
  has_owner_cookie : bool;
  origin_ok : bool;  (** [same_origin(request)]. *)
  sec_fetch_site : string option;
  has_query : bool;
  content_type : string option;  (** The raw header. *)
  body : string;  (** At most {!max_body}[ + 1] bytes of the body. *)
  op : Op.t;  (** The route's operation, resolved by the dispatcher. *)
}

val max_body : int
(** 16384. *)

val max_pending : int
(** 12: four helpers and eight waiting. *)

val refusal : status:int -> code:string -> G5_http.reply
(** [accounts_refusal]. *)

(** {1 Envelope} *)

type envelope = private {
  op : Op.t;
  status : int;
  ok : bool;
  json : tree;
  raw : string;
}
(** A helper reply that passed {!check_envelope}: the bytes to relay and the
    status they name. *)

val check_envelope : Op.t -> exit_code:int -> string -> envelope option
(** [_profile_envelope]: closed keys, a known status that agrees with [ok] and
    with the exit code, the line ending in a newline, no repeated key, and the
    shape of [data] for the operation (the public listing, the created profile,
    the consent policy, ...). [None] for anything else. Integers of any size
    count as [int] where Python's [type(x) is int] does. *)

val check_named : string -> exit_code:int -> string -> tree option
(** {!check_envelope} by the helper's operation name, which also names
    [profiles.provision-capabilities]; the validated reply. [None] for a name
    that is none of the twelve routes' or that one. *)

val replace_profiles : envelope -> tree list -> tree
(** The envelope's JSON with [data.profiles] replaced (the qualified listing).
*)

(** {1 Handler} *)

type env = {
  run : Invocation.t -> (int * string) option;
      (** [_profile_run]: the exit code and the first output line, or [None] (no
          helper, a timeout, an output over the cap). *)
  qualify : (tree list -> tree list) option;
      (** [_qualify_profiles] applied to a [profiles.list] reply when the native
          switch is qualified or on macOS; [None] otherwise. *)
  pending : int ref;  (** [ACCOUNTS_QUEUE["pending"]]. *)
}

val handle : env -> request -> G5_http.reply
(** [api_accounts], in Python's order: [Authorization] (401), owner cookie
    (401), origin and [Sec-Fetch-Site] (403), a query (400 [invalid-request]),
    for a POST the body (415, 413, 400), the busy counter (503 [busy]), the run
    and its envelope (503 [backend-helper-unavailable] when it gives none). *)

(** {1 Other helper replies} *)

type capabilities = { backends : string list; profiles : tree list }

val provision_capabilities :
  pending:int ref -> run:(Invocation.t -> (int * string) option) -> capabilities
(** [_provision_capabilities]: the helper's [data] when its envelope is valid
    and ok; otherwise no backend and no profile (also when too many runs wait).
*)

type managed_context = {
  reference : Invocation.managed_ref;
  roots : (string * G5_ids.Folder.t) list;  (** [config], [state]. *)
  executable : G5_ids.Folder.t;
  env : (string * string) list;  (** [CODEX_HOME]. *)
  unset : string list;
}

val managed_launch_context :
  pending:int ref ->
  run:(Invocation.t -> (int * string) option) ->
  Invocation.managed_ref ->
  (managed_context, [ `Refused ]) result
(** [_managed_launch_context]: [Error `Refused] is the 409 of
    {!managed_profile_refused}. *)

val managed_profile_refused : string
