(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


(** The account id and profile-revision syntax of server.py. *)

val account_id : string -> bool
(** [ACCOUNT_ID_RE.fullmatch]: [[a-z0-9-]{1,32}] ("default" included). *)

val accounts_id : Yojson.Safe.t -> bool
(** [_accounts_id]: a profile id, never "default". *)

val accounts_digest : Yojson.Safe.t -> bool
(** [_accounts_digest]: 64 lowercase hex digits. *)
