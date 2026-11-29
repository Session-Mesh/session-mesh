(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type error = No_closing_quotation | No_escaped_character

exception Fail of error

let is_space = function ' ' | '\t' | '\r' | '\n' -> true | _ -> false

(* CPython's shlex.read_token with posix=True, whitespace_split=True and no
   commenters, one byte at a time. *)
type state = Space | Word | Quote of char | Escape of escaped
and escaped = In_word | In_quote of char

let split text =
  let n = String.length text in
  let pos = ref 0 in
  let read_token () =
    let token = Buffer.create 16 in
    let quoted = ref false in
    let rec go state =
      let next = if !pos < n then Some text.[!pos] else None in
      if next <> None then incr pos;
      match state with
      | Space -> (
          match next with
          | None -> `Eof
          | Some c when is_space c ->
              if Buffer.length token > 0 || !quoted then `Token else go Space
          | Some '\\' -> go (Escape In_word)
          | Some (('"' | '\'') as q) -> go (Quote q)
          | Some c ->
              Buffer.add_char token c;
              go Word)
      | Quote q -> (
          quoted := true;
          match next with
          | None -> raise (Fail No_closing_quotation)
          | Some c when c = q -> go Word
          | Some '\\' when q = '"' -> go (Escape (In_quote q))
          | Some c ->
              Buffer.add_char token c;
              go state)
      | Escape back -> (
          match next with
          | None -> raise (Fail No_escaped_character)
          | Some c ->
              (match back with
              | In_quote q when c <> '\\' && c <> q ->
                  Buffer.add_char token '\\'
              | In_quote _ | In_word -> ());
              Buffer.add_char token c;
              go (match back with In_word -> Word | In_quote q -> Quote q))
      | Word -> (
          match next with
          | None -> `Token
          | Some c when is_space c -> `Token
          | Some (('"' | '\'') as q) -> go (Quote q)
          | Some '\\' -> go (Escape In_word)
          | Some c ->
              Buffer.add_char token c;
              go Word)
    in
    match go Space with
    | `Eof -> None
    | `Token ->
        if Buffer.length token = 0 && not !quoted then None
        else Some (Buffer.contents token)
  in
  try
    let rec loop acc =
      match read_token () with
      | None -> Ok (List.rev acc)
      | Some word -> loop (word :: acc)
    in
    loop []
  with Fail e -> Error e

let safe = function
  | 'a' .. 'z'
  | 'A' .. 'Z'
  | '0' .. '9'
  | '_' | '@' | '%' | '+' | '=' | ':' | ',' | '.' | '/' | '-' ->
      true
  | _ -> false

let quote s =
  if s = "" then "''"
  else if String.for_all safe s then s
  else "'" ^ String.concat "'\"'\"'" (String.split_on_char '\'' s) ^ "'"

let join words = String.concat " " (List.map quote words)
