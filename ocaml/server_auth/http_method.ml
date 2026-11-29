(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t =
  | Get
  | Head
  | Post
  | Put
  | Delete
  | Patch
  | Options
  | Extension of string

let is_tchar = function
  | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' -> true
  | '!' | '#' | '$' | '%' | '&' | '\'' | '*' | '+' | '-' | '.' | '^' | '_' | '`'
  | '|' | '~' ->
      true
  | _ -> false

let of_string = function
  | "GET" -> Ok Get
  | "HEAD" -> Ok Head
  | "POST" -> Ok Post
  | "PUT" -> Ok Put
  | "DELETE" -> Ok Delete
  | "PATCH" -> Ok Patch
  | "OPTIONS" -> Ok Options
  | other when other <> "" && String.for_all is_tchar other ->
      Ok (Extension other)
  | _ -> Error `Bad_method

let to_string = function
  | Get -> "GET"
  | Head -> "HEAD"
  | Post -> "POST"
  | Put -> "PUT"
  | Delete -> "DELETE"
  | Patch -> "PATCH"
  | Options -> "OPTIONS"
  | Extension name -> name

let equal a b = String.equal (to_string a) (to_string b)

let as_route_method = function
  | Head -> Get
  | (Get | Post | Put | Delete | Patch | Options | Extension _) as m -> m
