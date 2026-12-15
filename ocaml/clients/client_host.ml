(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module type S = Mesh_pty_support.Mesh_pty_client_policy.DRIVER

module Make (Name : sig val name : string end) : S = struct
  let kernel_names = if Name.name = "vibe" then [ "vibe"; "vibe-rs" ] else [ Name.name ]
  let stop_requires_identity = Name.name = "pi"
  let idle_input = List.mem Name.name [ "codex"; "claude"; "opencode"; "gemini"; "vibe" ]
  let argv_matches = function
    | [] -> false
    | argv0 :: rest as argv ->
        List.mem (Filename.basename argv0) kernel_names
        || (Name.name = "gemini" &&
            List.mem (Filename.basename argv0) [ "node"; "nodejs" ] &&
            match List.find_opt (fun word -> not (String.starts_with ~prefix:"-" word)) rest with
            | Some script -> List.mem (Filename.basename script) [ "gemini"; "gemini.js" ]
            | None -> false)
        || (Name.name = "pi" && Mesh_agent_session.of_argv argv = Some "pi")
end
