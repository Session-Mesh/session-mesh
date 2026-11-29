(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Session_name = struct
  type t = string

  let of_string s =
    let n = String.length s in
    if
      n >= 1 && n <= 48
      && String.for_all
           (function
             | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true
             | _ -> false)
           s
    then Ok s
    else Error `Invalid_session_name

  let to_string s = s
end

module Master_token = struct
  type t = string

  let of_string s =
    if String.length s >= 32 then Ok s else Error `Token_too_short

  let matches t candidate = candidate <> "" && Eqaf.equal candidate t

  let hmac_hex t message =
    Digestif.SHA256.(hmac_string ~key:t message |> to_hex)

  let to_secret t = t
end

module Cookie_generation = struct
  type t = int

  let initial = 0
  let next g = g + 1
  let to_int g = g

  let cookie_value token g =
    Master_token.hmac_hex token
      (if g = 0 then "session-mesh"
       else Printf.sprintf "session-mesh\000gen=%d" g)
end

module Socket_path = struct
  type t = string

  let of_string s =
    if Filename.is_relative s then Error `Not_absolute
    else if String.length s > 107 then Error `Too_long
    else Ok s

  let to_string s = s
end

module Geometry = struct
  type t = { rows : int; cols : int }

  (* Python's int(): optional sign, decimal digits (underscores between them
     are accepted by both). OCaml's own prefixes (0x, 0o, 0b) are refused
     before int_of_string sees them. Unicode digits and spaces, which Python
     also takes, are a known divergence for shared vectors to settle. *)
  let decimal s =
    let body =
      if s <> "" && (s.[0] = '+' || s.[0] = '-') then
        String.sub s 1 (String.length s - 1)
      else s
    in
    body <> ""
    && String.for_all (function '0' .. '9' | '_' -> true | _ -> false) body
    && body.[0] <> '_'
    && body.[String.length body - 1] <> '_'

  let param value default =
    match value with
    | Some v when decimal (String.trim v) -> (
        match int_of_string_opt (String.trim v) with
        | Some n -> max 2 (min 1000 n)
        | None ->
            (* beyond the native int: Python clamps it to the nearer bound *)
            if String.trim v |> fun s -> s.[0] = '-' then 2 else 1000)
    | Some _ | None -> default

  let of_query ~rows ~cols = { rows = param rows 40; cols = param cols 120 }
end

module Close_code = struct
  type t =
    | Normal
    | Protocol_error
    | Invalid_payload
    | Policy_logout
    | Message_too_big
    | Restart

  let to_int = function
    | Normal -> 1000
    | Protocol_error -> 1002
    | Invalid_payload -> 1007
    | Policy_logout -> 1008
    | Message_too_big -> 1009
    | Restart -> 1012

  let reason = function
    | Policy_logout -> "logout"
    | Restart -> "restart"
    | Normal | Protocol_error | Invalid_payload | Message_too_big -> ""
end
