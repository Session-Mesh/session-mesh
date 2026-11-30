(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What a G5 handler answers, and the HTTP facts it reads, as aiohttp states
    them. *)

type tree = Yojson.Safe.t

(** A [Set-Cookie] the reply carries. *)
type cookie =
  | Set of {
      name : string;
      value : string;
      max_age : int;
      path : string;
      secure : bool;
      http_only : bool;
      same_site_strict : bool;
    }
  | Delete of { name : string; path : string }

type body =
  | Json of tree  (** [web.json_response]: [json.dumps], UTF-8. *)
  | Raw_json of string  (** Bytes relayed as [application/json]. *)
  | Text of string  (** An [HTTPException]'s text, [text/plain]. *)

type reply = {
  status : int;
  body : body;
  no_store : bool;  (** [Cache-Control: no-store]. *)
  retry_after : int option;  (** [Retry-After]. *)
  cookie : cookie option;
}

val json : ?status:int -> tree -> reply
(** [_json_reply]: no-store. *)

val exn : ?text:string -> int -> reply
(** [web.HTTP<Status>(text=...)]; without [text], aiohttp's
    ["<status>: <reason>"]. *)

val request_too_large : limit:int -> actual:int -> reply
(** [HTTPRequestEntityTooLarge(max_size, actual_size)]: the text aiohttp 3.14
    gives, which names the limit only ([actual] is kept for the callers that
    know it; older aiohttp versions add the actual size). *)

val content_type : string option -> string
(** aiohttp's [request.content_type] from the raw [Content-Type] header:
    lower-cased [type/subtype] without parameters; [application/octet-stream]
    when the header is absent; [text/plain] when it holds no [type/subtype]. *)

val secret_matches : tree -> string -> bool
(** [secret_matches(candidate, secret)]: a non-empty string against a non-empty
    secret, constant time; anything else is [false]. *)

val shlex_quote : string -> string
(** [shlex.quote]. *)
