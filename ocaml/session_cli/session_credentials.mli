(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The session token the mesh gives the shell of a session
    ([sessiontoken.issue]): [ms1.<name>.<nonce>.<mac>] with
    [mac = HMAC(HMAC(master, "session-mesh/session-token/v1"),
     "ms1\000<name>\000<nonce>")]. The master token is any text: the script does
    not check its length. *)

type nonce
(** 32 lower-case hexadecimal digits. *)

val nonce_of_bytes : string -> nonce
(** From 16 random bytes. *)

val nonce_to_string : nonce -> string

val fresh_nonce : unit -> (nonce, string) result
(** From the system's random source. *)

val issue : master:string -> name:string -> nonce:nonce -> string
