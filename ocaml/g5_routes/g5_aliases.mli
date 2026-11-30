(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The account alias helpers of server.py (855-1230): the checks of what the
    accounts program answered, the protected-folder history, what a page is told
    of the aliases, the launch line with an alias, and the native launch
    context. Pure: the program's answer is a value passed in, the files and the
    asyncio refresh scheduling are the caller's. *)

type tree = Yojson.Safe.t

(** {1 Aliases} *)

(** [_valid_account]: an alias as the program described it, checked again. *)
module Alias : sig
  type t = private {
    id : G5_ids.Profile_id.t;
    label : string;  (** 1 to 24 characters. *)
    claude_config_dir : G5_ids.Folder.t option;
    codex_home : G5_ids.Folder.t option;
    backend_labels : (G5_ids.Backend.t * string) list option;
        (** [None]: the field is absent. A field that is present and [null] is
            refused. *)
  }

  val of_tree : tree -> (t, string) result
  (** [Error] is the [AccountsUnavailable] message (["unexpected answer"],
      ["unexpected backend labels"]). Fields the check does not name are
      ignored, as in Python. *)

  val folder : t -> G5_env.member -> G5_ids.Folder.t option
end

(** [_valid_launch_profiles]: one (backend, alias) offered for launch. *)
module Launch_profile : sig
  type t = {
    backend : G5_ids.Backend.t;
    id : G5_ids.Profile_id.t;
    label : string;
  }

  val list_of_tree : accounts:Alias.t list -> tree -> (t list, string) result
  (** At most 128, closed keys, no duplicate, and exactly the (backend, alias)
      pairs the aliases' [backend_labels] declare, with the same labels. *)
end

type declared = {
  accounts : Alias.t list;
  protected_roots : G5_ids.Folder.t list;
  launch_profiles : Launch_profile.t list option;
}
(** The result of reading the program's [list] answer
    ([_refresh_declared_accounts], after the helper ran). *)

val declared_of_answer : native:bool -> tree -> (declared, string) result
(** [Error] is the message printed before no alias is offered: a native profile
    mode needs [protected_roots] and [launch_profiles]; roots must be folders.
*)

(** {1 Protected folders} *)

val protected_max : int
(** 1024. *)

val parse_stored_protected : tree -> string list
(** The file's list, keeping only strings that are folders; [[]] for anything
    else. *)

val merge_protected :
  known:string list ->
  accounts:Alias.t list ->
  profile_roots:G5_ids.Folder.t list ->
  string list
(** [_protected_folders]: the declared folders (aliases' folders then profile
    roots, once each) kept whole, and as many earlier folders as fit under
    {!protected_max}, newest last, before them. *)

(** {1 Projections} *)

type state = {
  accounts : Alias.t list;
  launch_profiles : Launch_profile.t list option;
}

val projection : state -> tree
(** [accounts_projection]: a list of objects, in Python's key order. An alias
    with no [backend_labels] gives [{}] where Python raises [KeyError] (the
    page-facing listing then fails with a 500 there). *)

val label : state -> account:string -> backend:string option -> string
(** [account_label]: the label of a known alias for a backend ([opencode] is
    [opencode-v2]), or the id of one removed since. *)

val session_account : tree -> G5_ids.Account_id.t option
(** [session_account]: [meta.account] of a session, when an alias id. *)

val account_folder :
  state -> account:string -> kind:string -> G5_ids.Folder.t option
(** [account_folder]. *)

val with_account : string -> (string * string) list -> string
(** [with_account(command, environment)]:
    [env -u OVERRIDE... VAR=folder command]. *)

(** {1 Environment of an alias} *)

type refusal = { status : int; text : string }
(** An [HTTPBadRequest] or [HTTPConflict]. *)

val account_environment :
  declared:Alias.t list ->
  prepare:(string -> tree option) ->
  account:string option ->
  agent:string ->
  ((string * G5_ids.Folder.t) list, refusal) result
(** [account_environment]: [prepare] is the program's [prepare] answer's
    [account] field (or [None] when it refused). *)

(** {1 Native launch context} *)

module Launch_context : sig
  type t = private {
    backend : G5_ids.Backend.t;
    id : string;  (** The account asked for, as given. *)
    label : string;
    env : (string * G5_ids.Folder.t) list;
    unset : string list;
    roots : (string * G5_ids.Folder.t) list;
    registry_revision : G5_ids.Digest.t;
    context_revision : G5_ids.Digest.t;
  }
end

(** What the program's [launch-context] gave. *)
type context_answer =
  | Answered of tree
      (** The [context] field of its answer ([null] if absent). *)
  | Unavailable of string option  (** [AccountsUnavailable.code]. *)

val profile_launch_context :
  native:bool ->
  account:string option ->
  agent:string ->
  expected_revision:string option ->
  fetch:
    (backend:string ->
    account:string ->
    expected_revision:string option ->
    context_answer) ->
  (Launch_context.t option, refusal) result
(** [_profile_launch_context]: [Ok None] for the default account or a legacy
    registry; every refusal of Python in its order; a context that is not
    exactly what the program is bound to give is [ACCOUNT_REFUSED] (400). *)

(** {1 OpenCode transfer receipt} *)

val carry_native_id :
  request:(string * tree) list -> tree -> (string, unit) result
(** [_carry_opencode_request]'s receipt check: the native id only when the
    lineage repeats the request ([logical_id], [epoch], [source_profile],
    [target_profile], [parent_native_id]) and the id is [ses_...] and new. *)

val carry_error_code : string option -> string
(** The code a failed transfer is reported under: the program's when it is one
    of the seven that say the state is known, else [transfer_uncertain]. *)
