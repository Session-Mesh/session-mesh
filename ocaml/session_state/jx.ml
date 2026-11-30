(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Internal JSON helpers: objects as Python dicts (insertion order, last
   duplicate already merged by the decoder). *)
module Y = Yojson.Safe

let member k = function `Assoc l -> List.assoc_opt k l | _ -> None
let get k j = match member k j with Some v -> v | None -> `Null

(* dict[key] = value: in place when the key exists, appended otherwise *)
let set k v = function
  | `Assoc l ->
      if List.mem_assoc k l then `Assoc (List.map (fun (k', v') -> if k' = k then (k', v) else (k', v')) l)
      else `Assoc (l @ [ (k, v) ])
  | j -> j

let num = function `Int n -> Some (float_of_int n) | `Intlit s -> float_of_string_opt s | `Float f -> Some f | _ -> None
let string = function `String s -> Some s | _ -> None

(* Python truthiness of the JSON values the readers `or`-default *)
let truthy = function
  | `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false
  | `Float f -> f <> 0.
  | _ -> true

(* [hook.get("received") or 0] and similar *)
let num_or_zero j = match num j with Some f when truthy j -> f | _ -> 0.

let is_hex c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')
let is_alnum c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
