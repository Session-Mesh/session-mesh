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

val matches : pattern -> Request_target.t -> bool
(** Whether a request target matches, as aiohttp's resource would.

    Like aiohttp, the pattern is matched on {!Request_target.path_safe}: an
    encoded slash ([%2F]) never stands for a ['/'] of the pattern's fixed text
    ([/api%2Forganize] is a 404) and a tail ([{tail:.*}]) may hold one.

    Stricter than aiohttp:
    - a variable ([{name}]) holding an encoded slash does not match
      ([/api/board/a%2Fb] is a 404; aiohttp gives the handler ["a/b"]);
    - a [Static_prefix] does not match a path with a ["."] or [".."] segment,
      after decoding ([/static/..], [/static/%2E%2E/x], and also
      [/static/a/../app.js], which aiohttp normalises and resolves to the
      static route). *)

val variable : _ t -> string -> Request_target.t -> string option
(** The decoded value of the pattern's variable [name] in a target the route
    {!matches}, for example the [request_id] of
    ["/api/agent-mail/consent/{request_id}/decision"];
    [None] when the target does not match or the pattern has no such variable.
    The value never holds a ['/'] (an encoded slash does not match). *)

val accepts : _ t -> Http_method.t -> bool
(** The method is the route's, or HEAD on a GET route that answers HEAD. *)

type packed = Route : 'a t -> packed
