(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The master token file at start-up, as [load_token] in [server.py] makes it:
    [mesh-web] creates it when no other server has, so a fresh configuration
    directory no longer needs [server.py] to have run once. *)

val file_name : string
(** ["token"]. *)

val ensure :
  ?random:(int -> string) ->
  warn:(string -> unit) ->
  string ->
  (unit, string) result
(** [ensure ~warn conf_dir]:
    - creates [conf_dir] when missing (its parents at the default mode, the
      directory itself at 0700);
    - when nothing is at [conf_dir/token] (a dangling symbolic link counts as
      something: it is left alone, and reading the token then fails), writes
      [secrets.token_urlsafe(24)] and a newline (32 URL-safe base64 characters,
      no padding) to a new temporary file beside it, created exclusively at
      0600, flushed to disk, then linked under the name. The name never
      designates an empty or partial file, and a token another process links
      first is kept: [EEXIST] is not an error. The temporary file is always
      removed;
    - sets [conf_dir] to 0700 and the token to 0600, passing a one-line
      message to [warn] when it cannot (a managed or read-only configuration).

    The token is not returned: the caller reads the file, as every start does,
    and refuses an empty, short or unreadable one. [Error] carries a one-line
    message when the directory or the file cannot be created. [random n] gives
    [n] random bytes (default: [/dev/urandom]). *)

val token_urlsafe : string -> string
(** [secrets.token_urlsafe]'s encoding of raw bytes: base64url, no padding. *)
