(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = (string * string) list

let hex c =
  match c with
  | '0' .. '9' -> Some (Char.code c - 48)
  | 'a' .. 'f' -> Some (Char.code c - 87)
  | 'A' .. 'F' -> Some (Char.code c - 55)
  | _ -> None

let unquote_plus s =
  let n = String.length s in
  let b = Buffer.create n in
  let rec go i =
    if i < n then
      match s.[i] with
      | '+' ->
          Buffer.add_char b ' ';
          go (i + 1)
      | '%' when i + 2 < n -> (
          match (hex s.[i + 1], hex s.[i + 2]) with
          | Some h, Some l ->
              Buffer.add_char b (Char.chr ((h lsl 4) lor l));
              go (i + 3)
          | _ ->
              Buffer.add_char b '%';
              go (i + 1))
      | c ->
          Buffer.add_char b c;
          go (i + 1)
  in
  go 0;
  Buffer.contents b

let of_string q =
  if q = "" then []
  else
    String.split_on_char '&' q
    |> List.map (fun kv ->
        match String.index_opt kv '=' with
        | Some i ->
            ( unquote_plus (String.sub kv 0 i),
              unquote_plus (String.sub kv (i + 1) (String.length kv - i - 1)) )
        | None -> (unquote_plus kv, ""))

let of_target target =
  match String.index_opt target '?' with
  | None -> []
  | Some i ->
      of_string (String.sub target (i + 1) (String.length target - i - 1))

let first t k = List.assoc_opt k t
let all t k = List.filter_map (fun (k', v) -> if k' = k then Some v else None) t
let mem t k = List.mem_assoc k t
let keys t = List.map fst t
