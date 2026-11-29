(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner as [server.py] proves it today: the [mesh_auth] cookie bound to
    the cookie generation on disk, or the master token as a Bearer. This is the
    baseline {!Auth.OWNER_AUTHORITY}. A passkey-based provider replaces it later
    behind the same signature. *)

module Generation_cache : sig
  type t
  (** [cookiegen.Generation]: the generation of one file, read again whenever
      the file's inode, modification time or size changes (one [stat] per
      request). The value read is filed under the key taken before the read,
      so a file replaced while it was read is read again on the next request.
      Stricter than [cookiegen]: Python stats after the read and keeps the old
      generation under the new file's key, so cookies revoked by a logout-all
      in that window keep working until the file changes again. *)

  val create :
    ?read:(warn:(string -> unit) -> string -> (Mesh_generation.t, string) result) ->
    warn:(string -> unit) ->
    string ->
    t
  (** [read] is {!Mesh_generation.read} (the default); tests pass a reader that
      lets the file change while it runs. *)

  val current : t -> (Mesh_generation.t, string) result
  (** {post} the generation on disk. The file is created at 0 when absent, and
      a damaged file is repaired to a clock-based value (every cookie
      refused), as [cookiegen.read].
      {violators} a file that cannot be read or written.
      {violates} [Error]: no generation, so no cookie matches. *)

  val bump : t -> (Mesh_generation.t, string) result
  (** [cookiegen.bump]: raise by one, atomically replace the file, forget the
      cached value. *)
end

type t

val create : Master_token.t -> Generation_cache.t -> t

val prove : t -> Request_view.t -> Auth.owner_evidence option
(** [authed]: [Browser_session] when {!Owner_cookie.find} gives a value equal
    (constant time) to the cookie of the current generation; otherwise
    [Machine_bearer] when the one [Authorization] header is
    ["Bearer " ^ master token]. An unreadable generation file proves no cookie.
*)

type sign_in_proof = string
(** The token typed into [/login] (form field or [?token=]). *)

val sign_in :
  t ->
  scheme:Request_view.scheme ->
  sign_in_proof ->
  (string list, [ `Refused ]) result
(** [login_page] / [login_post]: when [secret_matches(candidate, TOKEN)],
    ["mesh_auth=<cookie>; HttpOnly; Max-Age=2592000; Path=/; SameSite=Strict"]
    with ["; Secure"] for [Https], as aiohttp's [set_cookie] writes it. Refused
    too when the generation file cannot be read. *)

val sign_out_cookies : string list
(** [del_cookie("mesh_auth")] as aiohttp writes it. *)

val revoke_browser_sessions :
  t -> (unit, [ `Revocation_failed of string ]) result
(** [api_logout_all]'s revocation: {!Generation_cache.bump}. *)

val cookie_value : t -> (string, string) result
(** The one cookie value valid now, for [Set-Cookie] after a login. *)
