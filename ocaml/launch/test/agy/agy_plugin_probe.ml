(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* One JSON request on standard input, {"source_dir": ..., "bridge": ...,
   "event": ...} (bridge and event optional), and on standard output
   {"ok": {file name: text}} (Launch_agy_plugin.files, in its order) or
   {"error": message}. The installation is read from this process's
   environment, as agentmcp.py reads it at import. *)

module J = Launch_json

let field k = function J.Object f -> List.assoc_opt k f | _ -> None
let str k j = match field k j with Some (J.String s) -> Some s | _ -> None

let answer v =
  print_string (J.encode ~ensure_ascii:true J.Compact v);
  print_newline ()

let () =
  match J.decode (In_channel.input_all stdin) with
  | Error e -> answer (J.Object [ ("error", J.String (J.error_message e)) ])
  | Ok request -> (
      let source_dir = Option.value ~default:"" (str "source_dir" request) in
      let hooks =
        In_channel.with_open_bin
          (Filename.concat source_dir "agent-hooks.json")
          In_channel.input_all
      in
      match Result.map_error J.error_message (J.decode hooks) with
      | Error e -> answer (J.Object [ ("error", J.String e) ])
      | Ok hooks -> (
          match Launch_install.load ~env:Sys.getenv_opt ~source_dir ~hooks with
          | Error e ->
              answer
                (J.Object
                   [ ("error", J.String (Launch_install.error_message e)) ])
          | Ok install ->
              let files =
                Launch_agy_plugin.files ?bridge:(str "bridge" request)
                  ?event:(str "event" request) install
              in
              answer
                (J.Object
                   [
                     ( "ok",
                       J.Object (List.map (fun (n, t) -> (n, J.String t)) files)
                     );
                   ])))
