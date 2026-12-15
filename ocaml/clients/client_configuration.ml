(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let presets = Client_registry.declarations Mesh_clients.registry
  |> List.concat_map (fun (module C : Client_intf.CLIENT) -> C.presets)

include Launch_settings.With_catalogue (struct let presets = presets end)
