(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type status = Bad_request | Conflict | Service_unavailable

type t =
  | Http of { status : status; text : string }
  | Gemini_settings_refused of string
  | Crash of string

type 'a r = ('a, t) result

let code = function
  | Http { status = Bad_request; _ } -> 400
  | Http { status = Conflict; _ } -> 409
  | Http { status = Service_unavailable; _ } | Gemini_settings_refused _ -> 503
  | Crash _ -> 500

let text = function
  | Http { text; _ } | Gemini_settings_refused text | Crash text -> text
