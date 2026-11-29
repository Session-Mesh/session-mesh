(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type part = Literal of string | Variable of string | Rest_any | Rest_nonempty
type pattern = Parts of part list | Static_prefix of string

type 'a t = {
  meth : Http_method.t;
  head : bool;
  pattern : pattern;
  auth : 'a Auth.auth_class;
}

let make meth ~head pattern auth = { meth; head; pattern; auth }
let meth r = r.meth
let head r = r.head
let pattern r = r.pattern
let auth r = r.auth

let pattern_text = function
  | Static_prefix p -> p
  | Parts parts ->
      String.concat ""
        (List.map
           (function
             | Literal s -> s
             | Variable v -> "{" ^ v ^ "}"
             | Rest_any -> "{tail:.*}"
             | Rest_nonempty -> "{tail:.+}")
           parts)

let id r = Http_method.to_string r.meth ^ " " ^ pattern_text r.pattern
let variable_char c = c <> '/' && c <> '{' && c <> '}'

let matches_path pattern path =
  let n = String.length path in
  let rec go parts i =
    match parts with
    | [] -> i = n
    | Rest_any :: _ -> true
    | Rest_nonempty :: _ -> i < n
    | Literal s :: rest ->
        let k = String.length s in
        i + k <= n && String.equal (String.sub path i k) s && go rest (i + k)
    | Variable _ :: rest ->
        let j = ref i in
        while !j < n && variable_char path.[!j] do
          incr j
        done;
        !j > i && go rest !j
  in
  match pattern with
  | Static_prefix p -> String.equal path p || String.starts_with ~prefix:(p ^ "/") path
  | Parts parts -> go parts 0

let accepts r m =
  Http_method.equal r.meth m
  || r.head
     && Http_method.equal m Http_method.Head
     && Http_method.equal r.meth Http_method.Get

type packed = Route : 'a t -> packed
