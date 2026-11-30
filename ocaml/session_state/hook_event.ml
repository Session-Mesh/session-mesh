(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe

type kind = Working | Waiting_permission | Waiting_question | Done | Error

let kind_to_string = function
  | Working -> "working"
  | Waiting_permission -> "waiting_permission"
  | Waiting_question -> "waiting_question"
  | Done -> "done"
  | Error -> "error"

let kind_of_string = function
  | "working" -> Some Working
  | "waiting_permission" -> Some Waiting_permission
  | "waiting_question" -> Some Waiting_question
  | "done" -> Some Done
  | "error" -> Some Error
  | _ -> None

type t = {
  kind : kind;
  at : float;
  received : float;
  received_steady : float;
  id : string option;
  detail : (string * Y.t) list option;
}

type error =
  | Too_large
  | Not_an_object
  | Unknown_field
  | Invalid_version
  | Invalid_type
  | Invalid_date
  | Invalid_id
  | Invalid_detail
  | Detail_too_large

let status = function Too_large | Detail_too_large -> 413 | _ -> 400

let message = function
  | Too_large | Detail_too_large -> ""
  | Not_an_object -> "JSON object expected"
  | Unknown_field -> "Unknown event field"
  | Invalid_version -> "Invalid event version"
  | Invalid_type -> "Invalid event type"
  | Invalid_date -> "Invalid event date"
  | Invalid_id -> "Invalid event ID"
  | Invalid_detail -> "Invalid detail"

let body_max = 8192
let detail_max = 2048

(* json.loads refuses the constants NaN, Infinity and -Infinity (parse_constant
   raises); outside a string, no other valid JSON text holds a capital N or I. *)
let has_constant text =
  let n = String.length text in
  let rec go i in_string =
    if i >= n then false
    else
      let c = text.[i] in
      if in_string then
        if c = '\\' then go (i + 2) true else go (i + 1) (c <> '"')
      else if c = '"' then go (i + 1) true
      else if c = 'N' || c = 'I' then true
      else go (i + 1) false
  in
  go 0 false

let decode_body text =
  if String.length text > body_max then Result.Error Too_large
  else if has_constant text then Result.Error Not_an_object
  else
    match
      Mesh_jsonl_value.decode
        { Mesh_jsonl_value.max_bytes = body_max; max_depth = 512; invalid_utf8 = Reject }
        text
    with
    | Ok (`Assoc _ as j) -> Ok j
    | Ok _ | Result.Error _ -> Result.Error Not_an_object

let is_id s =
  let n = String.length s in
  n >= 1 && n <= 64
  && String.for_all (fun c -> Jx.is_alnum c || c = '_' || c = '.' || c = ':' || c = '-') s

let is_detail_key s =
  let n = String.length s in
  n >= 1 && n <= 32
  && (s.[0] >= 'a' && s.[0] <= 'z')
  && String.for_all (fun c -> (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c = '_') s

let code_points s =
  let n = ref 0 in
  String.iter (fun c -> if Char.code c land 0xC0 <> 0x80 then incr n) s;
  !n

let finite f = Float.is_finite f

let check_detail value =
  let compact = Py_json.dumps ~ensure_ascii:false ~compact:true value in
  if String.length compact > detail_max then Result.Error Detail_too_large
  else
    match value with
    | `Assoc l when List.length l <= 8 ->
        let ok =
          List.for_all
            (fun (k, v) ->
              is_detail_key k
              &&
              match v with
              | `String s -> code_points s <= 256
              | `Bool _ | `Null -> true
              | `Int _ -> true
              | `Intlit s -> ( match float_of_string_opt s with Some f -> finite f | None -> false)
              | `Float f -> finite f
              | _ -> false)
            l
        in
        if ok then Ok l else Result.Error Invalid_detail
    | _ -> Result.Error Invalid_detail

let allowed = [ "v"; "type"; "at"; "id"; "detail" ]

let of_body ~now ~steady body =
  match body with
  | `Assoc fields -> (
      if List.exists (fun (k, _) -> not (List.mem k allowed)) fields then Result.Error Unknown_field
      else
        let version_ok =
          match List.assoc_opt "v" fields with
          | None -> true
          | Some (`Int 0) -> true
          | Some (`Float f) -> f = 0.
          | Some _ -> false
        in
        if not version_ok then Result.Error Invalid_version
        else
          match Option.bind (Jx.string (Jx.get "type" body)) kind_of_string with
          | None -> Result.Error Invalid_type
          | Some kind -> (
              let at =
                match List.assoc_opt "at" fields with
                | None -> Some now
                | Some (`Int _ | `Intlit _ | `Float _ as v) -> (
                    match Jx.num v with
                    | Some f when finite f && now -. 86400. <= f && f <= now +. 60. -> Some f
                    | _ -> None)
                | Some _ -> None
              in
              match at with
              | None -> Result.Error Invalid_date
              | Some at -> (
                  let at = Float.min at now in
                  let id_ok, id =
                    match List.assoc_opt "id" fields with
                    | None -> (true, None)
                    | Some (`String s) when is_id s -> (true, Some s)
                    | Some _ -> (false, None)
                  in
                  if not id_ok then Result.Error Invalid_id
                  else
                    let detail =
                      match List.assoc_opt "detail" fields with
                      | None -> Ok None
                      | Some d -> Result.map Option.some (check_detail d)
                    in
                    match detail with
                    | Result.Error e -> Result.Error e
                    | Ok detail -> Ok { kind; at; received = now; received_steady = steady; id; detail })))
  | _ -> Result.Error Not_an_object

let detail_json t = match t.detail with Some l -> `Assoc l | None -> `Assoc []

let hook_json t =
  `Assoc
    [ ("type", `String (kind_to_string t.kind)); ("at", `Float t.at); ("received", `Float t.received);
      ("id", match t.id with Some s -> `String s | None -> `Null);
      ("detail", match t.detail with Some l -> `Assoc l | None -> `Null) ]
