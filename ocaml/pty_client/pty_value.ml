(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Name = struct
  type t = string

  let of_string text = if String.is_valid_utf_8 text then Some text else None
  let to_string name = name
  let equal = String.equal
end

module Created = struct
  type t = Yojson.Safe.t

  let of_json = function
    | `Int _ as value -> Some value
    | `Float f as value when Float.is_finite f -> Some value
    | `Intlit _ | `Float _ | `Null | `Bool _ | `String _ | `List _ | `Assoc _
      ->
        None

  let of_float f = if Float.is_finite f then Some (`Float f) else None
  let to_json value = value

  let to_float = function
    | `Int n -> float_of_int n
    | `Float f -> f
    | `Intlit _ | `Null | `Bool _ | `String _ | `List _ | `Assoc _ -> nan

  let equal a b =
    match (a, b) with
    | `Int x, `Int y -> x = y
    | _ -> Float.equal (to_float a) (to_float b)
end

module Json = struct
  type t = Yojson.Safe.t
  type obj = (string * Yojson.Safe.t) list

  let of_yojson value = value
  let to_yojson value = value
  let obj fields = fields

  let obj_of_yojson = function
    | `Assoc fields -> Some fields
    | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _ ->
        None

  let obj_to_yojson fields = `Assoc fields
end

let truthy = function
  | `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false
  | `Float f -> f <> 0.
  | `Intlit _ | `Bool true | `Int _ | `String _ | `List _ | `Assoc _ -> true

let member key = function
  | `Assoc fields -> List.assoc_opt key fields
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _ ->
      None

let supports reply capability =
  match member "pty_capabilities" reply with
  | Some (`List values) ->
      let strings =
        List.filter_map
          (function
            | `String s -> Some s
            | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _
            | `Assoc _ ->
                None)
          values
      in
      List.length strings = List.length values
      && List.length (List.sort_uniq String.compare strings)
         = List.length strings
      && List.mem capability strings
  | Some _ | None -> false
