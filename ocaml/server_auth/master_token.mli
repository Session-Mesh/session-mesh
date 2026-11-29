(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The master token: the owner's credential and the root of the keys derived
    from it (the [mesh_auth] cookie, the session-token key). The secret never
    leaves this module: callers compare against it and ask for values derived
    from it, they cannot read it. *)

type t

val min_chars : int
(** 32, [MIN_TOKEN_CHARS]: what [secrets.token_urlsafe(24)] yields. *)

val of_file_text :
  string -> (t, [> `Not_utf8 | `Empty | `Too_short of int ]) result
(** {pre} the bytes of the token file.
    {post} [Ok] when the text is UTF-8 and, after [str.strip()] (Unicode
    whitespace), holds at least {!min_chars} code points; the token is that
    stripped text.
    {violators} invalid UTF-8; nothing but whitespace; fewer code points.
    {violates} [Error]; [load_token] refuses to start on each of them. *)

val secret_matches : candidate:string -> string -> bool
(** [secret_matches ~candidate secret] is [server.secret_matches]: false when
    either side is empty, otherwise a constant-time comparison of the bytes
    (time depends on the lengths only). *)

val matches : t -> string -> bool
(** [matches t candidate] is [secret_matches(candidate, TOKEN)]. *)

val cookie_value : t -> Mesh_generation.t -> string
(** [cookiegen.cookie_value(TOKEN, generation)]: lower-case hex of
    HMAC-SHA256(token, ["session-mesh"]) at generation 0, of HMAC-SHA256(token,
    ["session-mesh\000gen=<n>"]) above. *)

val session_token_signed : t -> string -> (string * string) option
(** [sessiontoken.signed]: [(name, nonce)] of a well-formed [ms1] token whose
    MAC this token's derived key produced, compared in constant time. *)

val session_token_issue : t -> name:string -> nonce:string -> string
(** [sessiontoken.issue], for tests and for the session launcher once ported.
    The caller has checked [name] and [nonce]. *)

val view_key : t -> string
(** [VIEW_KEY]: HMAC-SHA256(token, ["session-mesh/view/v2"]), raw. It signs
    [/view] capabilities only; neither the token nor the cookie nor the
    session-token key can be derived from it. *)
