(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** One route: method, path pattern and auth class. The type parameter is what
    the route's handler receives, fixed by the auth class. *)

type part =
  | Literal of string
  | Variable of string
      (** aiohttp [{name}]: one or more bytes, no ['/'], ['{'] or ['}']. *)
  | Rest_any  (** [{tail:.*}]: the rest of the path, possibly empty. *)
  | Rest_nonempty  (** [{tail:.+}]: the rest of the path, not empty. *)

type pattern =
  | Parts of part list
  | Static_prefix of string
      (** [add_static]: the prefix itself and every path starting with the
          prefix followed by ['/'] (the static handler then answers for the
          file). *)

type 'a t

val make : Http_method.t -> head:bool -> pattern -> 'a Auth.auth_class -> 'a t
(** {pre} [head] only with [Get]: aiohttp's [add_get] also answers HEAD unless
    [allow_head=False]; [add_static] answers both. A pattern's parts never put
    a [Variable] right before another [Variable] or a rest. *)

val meth : _ t -> Http_method.t
val head : _ t -> bool
val pattern : _ t -> pattern
val auth : 'a t -> 'a Auth.auth_class

val id : _ t -> string
(** ["<METHOD> <aiohttp path>"], unique in the registry. *)

val pattern_text : pattern -> string
(** The aiohttp path the pattern was written from, for example
    ["/api/board/{name}/revisions"] or ["/static"]. *)

val matches_path : pattern -> string -> bool
(** Whether a decoded path matches, as aiohttp's resource would (on the decoded
    path; aiohttp matches [path_safe], which keeps [%2F] and [%25] encoded, so
    an encoded slash inside a variable is a 404 here). *)

val accepts : _ t -> Http_method.t -> bool
(** The method is the route's, or HEAD on a GET route that answers HEAD. *)

type packed = Route : 'a t -> packed
