(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The URL [POST /api/external-open] hands to the desktop opener
    ([external.external_url]): a string of at most 16384 code points without a
    C0 control character, that [urllib.parse.urlsplit] of Python 3.12 splits
    without raising, with the scheme [http] or [https] (in any case) and a
    network location. [urlsplit]'s refusals are reproduced: a bracket without
    its pair, a bracketed host that is neither an IPv6 address (a scope allowed)
    nor an [IPvFuture] one, and a non-ASCII network location with a character
    whose NFKC form holds one of [/?#@:] (Unicode 15.0, {!Py_unicode}). *)

type t
(** A URL that passed; only {!of_json} builds one. *)

val of_json : Yojson.Safe.t option -> t option
(** [external_url(body.get("url") if isinstance(body, dict) else None)]: the
    decoded body, [None] when it was not JSON. *)

val to_string : t -> string
(** The value as received (a leading blank kept, as Python keeps it). *)

val opener : path:string option -> t -> (string * string list) option
(** [opener_argv]: the program found and its argv, [xdg-open URL], else
    [gio open URL], each looked up as [shutil.which] does on [path] (the
    server's [PATH]; unset: the C library's default search path, as
    [os.confstr("CS_PATH")]); [None] when neither is there. *)

val which : path:string option -> string -> string option
(** [shutil.which(cmd)] for a command without a directory part, on [path]
    ([PATH]; [os.defpath] when unset, none when empty). *)
