(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let digest arguments =
  let payload = Yojson.Safe.to_string (`List (List.map (fun argument -> `String argument) arguments)) in
  Digestif.SHA256.(to_hex (digest_string payload))

(* Startup prompts are appended as either [--, prompt] or one option token.
   Match the complete suffix against the launch metadata before removing it. *)
let strip proof argv =
  let strip_suffix prefix suffix =
    if prefix <> [] && digest suffix = proof then List.rev prefix else argv
  in
  match List.rev argv with
  | prompt :: "--" :: prefix -> strip_suffix prefix [ "--"; prompt ]
  | prompt :: prefix -> strip_suffix prefix [ prompt ]
  | [] -> argv
