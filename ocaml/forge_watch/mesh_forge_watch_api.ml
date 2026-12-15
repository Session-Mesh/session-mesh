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

type account = string

let account value =
  let length = String.length value in
  if length > 0 && length <= 32 && value <> "default"
     && (match value.[0] with 'a' .. 'z' -> true | _ -> false)
     && String.for_all (function 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true | _ -> false) value
  then Some value else None

let account_name value = value

let binding ~request = function
  | None -> request
  | Some account -> "@" ^ account ^ ":" ^ request

let selection binding =
  if String.starts_with ~prefix:"@" binding then
    match String.index_opt binding ':' with
    | None -> None
    | Some separator ->
        Option.map (fun account ->
            let start = separator + 1 in
            (String.sub binding start (String.length binding - start), Some account))
          (account (String.sub binding 1 (separator - 1)))
  else Some (binding, None)

let account_field = function
  | None -> []
  | Some value -> [ ("account", `String (account_name value)) ]

let binding_limit = 1024 + 34
