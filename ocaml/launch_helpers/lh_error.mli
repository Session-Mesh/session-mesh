(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What a launch helper raises in [server.py]: an HTTP error with its text, or
    an exception no handler of [POST /api/new] catches (a 500). *)

type status = Bad_request | Conflict | Service_unavailable

type t =
  | Http of { status : status; text : string }
  | Gemini_settings_refused of string
      (** [GeminiSettingsRefused] (a 503): a restore batch reports it for one
          entry and goes on. *)
  | Crash of string
      (** An exception that is not an HTTP error ([ValueError] of [shlex.split],
          [RuntimeError] of [expanduser], a non-UTF-8 version output...):
          aiohttp answers 500. *)

type 'a r = ('a, t) result

val code : t -> int
(** 400, 409, 503 or 500. *)

val text : t -> string
(** The answer's text (the exception's message for a {!Crash}). *)
