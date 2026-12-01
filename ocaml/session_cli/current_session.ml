(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let find ~shells ~parent ~pid ~named =
  let rec walk pid =
    if pid <= 1 then None
    else
      match List.assoc_opt pid shells with
      | Some name -> Some name
      | None -> (
          match parent pid with
          | Some next when next <> pid -> walk next
          | Some _ | None -> None)
  in
  match walk pid with
  | Some _ as found -> found
  | None -> (
      match named with
      | Some name when List.exists (fun (_, n) -> n = name) shells -> Some name
      | Some _ | None -> None)
