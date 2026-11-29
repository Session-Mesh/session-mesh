(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type duplicates = Refuse | Last_wins
type surrogates = Refuse_lone | Replace_lone

exception Not_strict

(* A recogniser of the RFC 8259 grammar that counts object members. The text
   has passed the shared decoder, so its nesting (and this recursion) is
   bounded, and it is valid UTF-8. *)
let strict_members surrogates text =
  let n = String.length text in
  let members = ref 0 in
  let at i = if i < n then text.[i] else '\000' in
  let rec ws i = match at i with ' ' | '\t' | '\n' | '\r' -> ws (i + 1) | _ -> i in
  let is_digit c = c >= '0' && c <= '9' in
  let is_hex = function '0' .. '9' | 'a' .. 'f' | 'A' .. 'F' -> true | _ -> false in
  let digits i =
    let rec go j = if is_digit (at j) then go (j + 1) else j in
    let j = go i in
    if j = i then raise Not_strict else j
  in
  let number i =
    let i = if at i = '-' then i + 1 else i in
    let i = if at i = '0' then i + 1 else if is_digit (at i) then digits i else raise Not_strict in
    let i = if at i = '.' then digits (i + 1) else i in
    match at i with
    | 'e' | 'E' ->
        let i = i + 1 in
        digits (match at i with '+' | '-' -> i + 1 | _ -> i)
    | _ -> i
  in
  (* The code unit of the [\\uXXXX] escape at [i], if there is one. *)
  let unit i =
    if at i = '\\' && at (i + 1) = 'u' && is_hex (at (i + 2)) && is_hex (at (i + 3)) && is_hex (at (i + 4))
       && is_hex (at (i + 5))
    then Some (int_of_string ("0x" ^ String.sub text (i + 2) 4))
    else None
  in
  let high u = u >= 0xD800 && u <= 0xDBFF and low u = u >= 0xDC00 && u <= 0xDFFF in
  let rec string i =
    if i >= n then raise Not_strict
    else
      match text.[i] with
      | '"' -> i + 1
      | '\\' -> (
          match at (i + 1), unit i with
          | ('"' | '\\' | '/' | 'b' | 'f' | 'n' | 'r' | 't'), _ -> string (i + 2)
          | 'u', Some u when not (high u || low u) -> string (i + 6)
          | 'u', Some _ when surrogates = Replace_lone -> string (i + 6)
          | 'u', Some u when high u -> (
              match unit (i + 6) with Some l when low l -> string (i + 12) | Some _ | None -> raise Not_strict)
          | _, (Some _ | None) -> raise Not_strict)
      | '\000' .. '\031' -> raise Not_strict
      | _ -> string (i + 1)
  in
  let literal i word =
    let l = String.length word in
    if i + l <= n && String.sub text i l = word then i + l else raise Not_strict
  in
  let rec value i =
    match at i with
    | '{' ->
        let i = ws (i + 1) in
        if at i = '}' then i + 1 else fields i
    | '[' ->
        let i = ws (i + 1) in
        if at i = ']' then i + 1 else items i
    | '"' -> string (i + 1)
    | 't' -> literal i "true"
    | 'f' -> literal i "false"
    | 'n' -> literal i "null"
    | '-' | '0' .. '9' -> number i
    | _ -> raise Not_strict
  and fields i =
    if at i <> '"' then raise Not_strict;
    let i = ws (string (i + 1)) in
    if at i <> ':' then raise Not_strict;
    let i = ws (value (ws (i + 1))) in
    incr members;
    match at i with ',' -> fields (ws (i + 1)) | '}' -> i + 1 | _ -> raise Not_strict
  and items i =
    let i = ws (value i) in
    match at i with ',' -> items (ws (i + 1)) | ']' -> i + 1 | _ -> raise Not_strict
  in
  match ws (value (ws 0)) with
  | i when i = n -> Some !members
  | _ -> None
  | exception Not_strict -> None

let rec members = function
  | `Assoc l -> List.fold_left (fun acc (_, v) -> acc + 1 + members v) 0 l
  | `List l -> List.fold_left (fun acc v -> acc + members v) 0 l
  | _ -> 0

(* The shared decoder collapses duplicated keys; fewer members in its tree
   than in the text means the text had some. *)
let decode limits duplicates surrogates text =
  match Mesh_jsonl_value.decode limits text with
  | Error _ as error -> error
  | Ok json -> (
      match strict_members surrogates text, duplicates with
      | None, (Refuse | Last_wins) -> Error (Mesh_jsonl_value.Invalid "not RFC 8259 JSON")
      | Some count, Refuse when count <> members json -> Error (Mesh_jsonl_value.Invalid "a duplicated key")
      | Some _, (Refuse | Last_wins) -> Ok json)

let number = function
  | `Int i -> Some (float_of_int i)
  | `Intlit s -> float_of_string_opt s
  | `Float f -> Some f
  | _ -> None

let exact_object keys = function
  | `Assoc l when List.length l = List.length keys && List.for_all (fun k -> List.mem_assoc k l) keys ->
      Some (fun k -> List.assoc k l)
  | _ -> None
