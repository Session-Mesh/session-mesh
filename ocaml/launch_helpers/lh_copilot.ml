(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Lh_types
open Lh_common

let copilot_args (c : config) reach =
  let plugin =
    Abs_path.to_string Abs_path.(c.source_dir / "copilot-mesh-plugin")
  in
  (match mesh_servers c Copilot ~reach:(Some reach) ~bridge:None with
    | [] -> []
    | servers ->
        let entries =
          List.map
            (fun (s : server) ->
              ( Server_name.to_string s.name,
                `Assoc
                  ([
                     ("type", `String "local");
                     ("command", `String s.command);
                     ("args", `List (List.map (fun arg -> `String arg) s.args));
                   ]
                  @
                  if s.env = [] then []
                  else
                    [
                      ( "env",
                        `Assoc (List.map (fun (k, v) -> (k, `String v)) s.env)
                      );
                    ]) ))
            servers
        in
        [
          "--additional-mcp-config";
          dumps (`Assoc [ ("mcpServers", `Assoc entries) ]);
        ])
  @
  if is_file c.sys (path_join plugin "hooks/hooks.json") then
    [ "--plugin-dir"; plugin ]
  else []

let copilot_command (c : config) command =
  match Launch_shlex.split command with
  | Error No_closing_quotation ->
      Error (Lh_error.Crash "ValueError: No closing quotation")
  | Error No_escaped_character ->
      Error (Lh_error.Crash "ValueError: No escaped character")
  | Ok ("copilot" :: _ as argv) ->
      let own = copilot_args c (mesh_reach_env c) in
      let helper = Launch_shlex.quote (Launch_install.event_helper c.install) in
      Ok
        (Shell_line.unsafe_of_string
           (Printf.sprintf "env MESH_EVENT_BIN=%s %s" helper
              (Launch_shlex.join (argv @ own))))
  | Ok _ ->
      Error
        (Lh_error.Http
           { status = Bad_request; text = "Non-canonical Copilot command" })
