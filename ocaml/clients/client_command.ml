(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type t = string list
let of_argv = function
  | program :: _ as argv
      when program <> "" && not (List.exists (fun word -> String.contains word '\000') argv) -> Some argv
  | _ -> None
let argv command = command
