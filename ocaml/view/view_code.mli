(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [codeview.py]: source files shown read-only in Monaco, under the same
    opaque-origin sandbox and no-data-out policy as rendered Markdown. *)

val max_bytes : int
(** 4 MiB: a larger source file is served as plain text. *)

val code_lang : (string * string) list
(** [CODE_LANG]: extension to Monaco language id, in Python's order. *)

val code_names : (string * string) list
(** [CODE_NAMES]: file name to language id. *)

val language_for : string -> string option
(** [language_for(path)] of a file name: the name's entry first, then its
    lower-cased suffix's. *)

val is_text : string -> bool
(** No NUL byte in the first 8192 bytes. *)

module Nonce : sig
  type t

  val generate : unit -> t
  (** [secrets.token_urlsafe(16)]: 16 bytes from [/dev/urandom], URL-safe
      base64 without padding (22 characters). *)

  val of_string : string -> t option
  (** A nonce given by the caller: 1 to 64 characters of [A-Za-z0-9_-]
      (nothing that can leave a CSP source expression or an HTML
      attribute). *)

  val to_string : t -> string
end

val code_csp : Nonce.t -> sandbox:string -> string
(** [code_csp(nonce, sandbox)]. *)

val html_escape : string -> string
(** The ampersand, angle brackets and double quote escaped (not the single quote), as [codeview._html_escape]. *)

val script_json : ensure_ascii:bool -> string -> string
(** The text as a JSON string that cannot leave a script element: [</] is
    written [<\/] and [<!--] is written with the [!] escaped as [\u0021]; with
    [ensure_ascii = false], U+2028 and U+2029 are escaped too. *)

val fill : string -> (string * string) list -> string
(** One pass over [{{name}}] placeholders whose name is in the list: a
    substituted value is never rescanned. Other text is kept. *)

val decode_replace : string -> string
(** [bytes.decode("utf-8", errors="replace")]: each maximal invalid
    subpart becomes U+FFFD. *)

val code_page :
  template:string -> monaco_version:string -> name:string -> text:string -> Nonce.t -> language:string -> string
(** [code_page]: [static/code.html] with title, source, nonce, language and
    Monaco version filled in. *)

val monaco_version : loader_js:string -> string
(** [_monaco_version]: [Version: <v>] in the first 2000 code points of
    Monaco's [vs/loader.js], or {v unknown v}. *)

val monaco_file :
  monaco:View_path.resolved View_path.t ->
  string ->
  (View_path.resolved View_path.t, [ `Not_found | `Server_error ]) result
(** [monaco_lib]'s path check: [(MONACO / tail).resolve()] strictly below
    the (resolved) Monaco directory and a regular file. [`Not_found] is the
    404 (a NUL byte included); [`Server_error] a symbolic link loop, which
    Python lets escape. *)
