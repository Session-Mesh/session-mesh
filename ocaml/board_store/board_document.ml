(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module J = Yojson.Safe
module Revision = Board_ids.Revision

let max_elements = 1000
let max_depth = 64
let max_nodes = 10000
let max_bytes = 1024 * 1024

type t = { elements : J.t list; app_state : J.t; revision : Revision.t }
type error = Malformed | Too_large

let empty = { elements = []; app_state = `Assoc []; revision = Revision.zero }

let valid_json value =
  let count = ref 0 in
  let rec go depth v =
    incr count;
    if !count > max_nodes || depth > max_depth then false
    else
      match v with
      | `Null | `Bool _ | `String _ | `Int _ | `Intlit _ -> true
      | `Float f -> Float.is_finite f
      | `List l -> List.for_all (go (depth + 1)) l
      | `Assoc l -> List.for_all (fun (_, x) -> go (depth + 1) x) l
      | `Tuple _ | `Variant _ -> false
  in
  go 0 value

let to_json d =
  `Assoc
    [ ("elements", `List d.elements); ("appState", d.app_state); ("files", `Assoc []);
      ("version", `Int (Revision.to_int d.revision)) ]

let is_image e = match e with `Assoc l -> List.assoc_opt "type" l = Some (`String "image") | _ -> false
let is_object = function `Assoc _ -> true | _ -> false

let of_json raw =
  match Board_json.exact_object [ "elements"; "appState"; "files"; "version" ] raw with
  | None -> Error Malformed
  | Some get -> (
      match get "elements", get "appState", get "files", get "version" with
      | `List elements, (`Assoc _ as app_state), `Assoc [], `Int v
        when List.length elements <= max_elements
             && List.for_all is_object elements
             && (not (List.exists is_image elements)) -> (
          match Revision.of_int v with
          | None -> Error Malformed
          | Some revision ->
              if not (valid_json raw) then Error Malformed
              else
                let d = { elements; app_state; revision } in
                if String.length (J.to_string (to_json d)) > max_bytes then Error Too_large else Ok d)
      | _ -> Error Malformed)

let revision d = d.revision
let with_revision d next = { d with revision = Revision.of_next next }
let element_count d = List.length d.elements

module Diff = struct
  type t = Unavailable | Available of { added : int; removed : int; modified : int }
end

let identities d =
  let rec go seen = function
    | [] -> Some seen
    | `Assoc l :: rest -> (
        match List.assoc_opt "id" l, List.assoc_opt "version" l with
        | Some (`String id), Some (`Int v) when id <> "" && v >= 0 && not (List.mem_assoc id seen) ->
            go ((id, v) :: seen) rest
        | _ -> None)
    | _ :: _ -> None
  in
  go [] d.elements

let diff before after =
  match identities before, identities after with
  | Some b, Some a ->
      let same = List.length a = List.length b && List.for_all (fun (k, v) -> List.assoc_opt k b = Some v) a in
      if same then Diff.Unavailable
      else
        let count p l = List.length (List.filter p l) in
        Diff.Available
          { added = count (fun (k, _) -> not (List.mem_assoc k b)) a;
            removed = count (fun (k, _) -> not (List.mem_assoc k a)) b;
            modified =
              count (fun (k, v) -> match List.assoc_opt k a with Some v' -> v <> v' | None -> false) b }
  | None, _ | _, None -> Diff.Unavailable
