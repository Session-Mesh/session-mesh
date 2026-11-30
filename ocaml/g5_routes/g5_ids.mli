(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The values the account routes check by pattern, as types that only their
    checks can build. *)

(** [ACCOUNT_ID_RE]: [[a-z0-9-]{1,32}] (the alias of a session's meta). *)
module Account_id : sig
  type t = private string

  val of_string : string -> t option
end

(** [_accounts_id]: an {!Account_id} that is not ["default"], as the profile
    helper accepts one. *)
module Profile_id : sig
  type t = private string

  val of_string : string -> t option
  val account : t -> Account_id.t
end

(** A SHA-256 digest in lowercase hex. *)
module Digest : sig
  type t = private string

  val of_string : string -> t option
end

(** [_ACCOUNT_PATH_RE]: [/[A-Za-z0-9._+@/-]{1,1023}], shell-safe, absolute. *)
module Folder : sig
  type t = private string

  val of_string : string -> t option
end

(** The four backends the helper knows. *)
module Backend : sig
  type t = Claude | Codex | Opencode_v2 | Pi

  val of_string : string -> t option
  (** ["claude"], ["codex"], ["opencode-v2"], ["pi"]. *)

  val to_string : t -> string
  val all : t list
end

(** A consent choice. *)
module Confirmation : sig
  type t = Ask | Skip

  val of_string : string -> t option
end
