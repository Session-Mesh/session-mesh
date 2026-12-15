(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let clients = Client_registry.host Mesh_clients.registry

let run arguments =
  match arguments with
  | [] -> Mesh_ptyhost.run ~clients ()
  | [ "--private-preset-directory"; directory ] ->
      Mesh_ptyhost.run ~clients ~private_preset_directory:directory ()
  | [ "--agent-preset-config"; path; expected_sha256 ] ->
      Mesh_ptyhost.run ~clients ~agent_preset_config:(path, expected_sha256) ()
  | [
   "--private-preset-directory";
   directory;
   "--agent-preset-config";
   path;
   expected_sha256;
  ] ->
      Mesh_ptyhost.run ~clients ~private_preset_directory:directory
        ~agent_preset_config:(path, expected_sha256) ()
  | _ -> invalid_arg "host startup arguments"
