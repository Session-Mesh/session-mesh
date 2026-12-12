(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let valid_grant_id id = Option.is_some (Mesh_mail_ids.Hex32.of_string id)

type refusal = Invalid_request | Forge_unconfigured | Refused | Limit

let refusal_status = function
  | Invalid_request -> 400
  | Refused -> 403
  | Forge_unconfigured | Limit -> 409

let refusal_code = function
  | Invalid_request -> "invalid_request"
  | Forge_unconfigured -> "forge_unconfigured"
  | Refused -> "refused"
  | Limit -> "limit"

let refusal_of ~status ~code =
  List.find_opt
    (fun r -> refusal_status r = status && refusal_code r = code)
    [ Invalid_request; Forge_unconfigured; Refused; Limit ]

let pending_status = 202
let pending id = `Assoc [ ("pending", `Assoc [ ("id", `String id) ]) ]

let pending_id = function
  | `Assoc [ ("pending", `Assoc [ ("id", `String id) ]) ] when valid_grant_id id -> Some id
  | _ -> None
