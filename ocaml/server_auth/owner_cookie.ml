(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = Absent | Value of string | Ambiguous

let name = "mesh_auth"

let trim s =
  let is_space c = c = ' ' || c = '\t' in
  let n = String.length s in
  let i = ref 0 and j = ref (n - 1) in
  while !i < n && is_space s.[!i] do
    incr i
  done;
  while !j >= !i && is_space s.[!j] do
    decr j
  done;
  String.sub s !i (!j - !i + 1)

let allowed c =
  (c >= '\x21' && c <= '\x7e' && c <> '"' && c <> '\\') || c = ' ' || c = '\t'

let of_header header =
  if not (String.for_all allowed header) then Ambiguous
  else
    let found =
      String.split_on_char ';' header
      |> List.filter_map (fun part ->
          match String.index_opt part '=' with
          | Some i when String.equal (trim (String.sub part 0 i)) name ->
              Some (trim (String.sub part (i + 1) (String.length part - i - 1)))
          | Some _ | None -> None)
    in
    match found with
    | [] -> Absent
    | [ v ] -> Value v
    | _ :: _ :: _ -> Ambiguous

let find request =
  match Request_view.header request "cookie" with
  | Request_view.Absent -> Absent
  | Request_view.Many -> Ambiguous
  | Request_view.One header -> of_header header
