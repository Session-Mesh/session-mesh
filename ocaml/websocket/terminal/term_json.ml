(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let max_bytes = 256 * 1024
let max_depth = 32

let limits =
  { Mesh_jsonl_value.max_bytes; max_depth; invalid_utf8 = Reject }

let decode s =
  match Mesh_jsonl_value.decode limits s with
  | Ok v -> Ok v
  | Error (Too_large | Too_deep | Invalid _) -> Error `Invalid

let exact_fields keys (v : Yojson.Safe.t) =
  match v with
  | `Assoc fields
    when List.length fields = List.length keys
         && List.for_all (fun k -> List.mem_assoc k fields) keys ->
      Some (fun k -> List.assoc k fields)
  | `Assoc _ | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _
  | `List _ ->
      None

let number_equal (v : Yojson.Safe.t) f =
  match v with
  | `Int i ->
      (* exact *)
      Float.is_integer f && Float.abs f < 0x1p62 && Float.to_int f = i
  | `Float g -> g = f
  | `Null | `Bool _ | `Intlit _ | `String _ | `Assoc _ | `List _ -> false

let to_string v = Yojson.Safe.to_string v
