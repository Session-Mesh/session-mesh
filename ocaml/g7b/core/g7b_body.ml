(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type reply = { status : int; body : Yojson.Safe.t; no_store : bool }

let json ?(status = 200) ?(no_store = false) body = { status; body; no_store }
let body_max = Mesh_jsonl_value.default_limits.max_bytes

(* The former aiohttp 3.14 server's text; older versions also named the
   size read so far, which depended on how the body arrived in chunks. *)
let too_large = G7b_error.http Payload_too_large ~text:(Printf.sprintf "Maximum request body size %d exceeded." body_max)
let read text = if String.length text > body_max then Error too_large else Ok text
let decode text = Mesh_jsonl_value.decode Mesh_jsonl_value.default_limits text

let json_object text =
  let* text = read text in
  match decode text with
  | Ok (`Assoc _ as body) -> Ok body
  | Ok (`Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _) | Error _ ->
      Error (G7b_error.bad_request "JSON object expected")

let reply_json = function
  | Ok r ->
      `Assoc [ ("status", `Int r.status); ("body", r.body); ("no_store", `Bool r.no_store) ]
  | Error (G7b_error.Http h) ->
      `Assoc
        ([ ("status", `Int (G7b_error.code h.status)); ("text", `String (G7b_error.text_of h)) ]
        @ match h.cls with
          | Json_refusal -> [ ("json", `Bool true) ]
          | Plain | Host_not_reached | Host_bad_reply | Creation_uncertain | Gemini_settings_refused | Released_stale_interrupt -> [])
  | Error G7b_error.Cancelled -> `Assoc [ ("error", `String "cancelled") ]
  | Error _ -> `Assoc [ ("status", `Int 500); ("text", `String "500 Internal Server Error\n\nServer got itself in trouble") ]

(* [re.fullmatch(r"[A-Za-z0-9_-]{1,48}", s)] *)
let valid_name s =
  let n = String.length s in
  n >= 1 && n <= 48
  && String.for_all (fun c -> (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c = '_' || c = '-') s
