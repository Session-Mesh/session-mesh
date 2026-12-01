(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* describe_probe PID...: one line per pid, json.dumps(discover.describe(procs,
   pid)), all in one listing scope, then the rollout cache saved. *)

let () =
  let pids = List.map int_of_string (List.tl (Array.to_list Sys.argv)) in
  let home = match Sys.getenv_opt "HOME" with Some h when h <> "" -> h | _ -> failwith "HOME" in
  let platform =
    {
      Mesh_pty_processes.live with
      command_line = (fun pid -> Ok (Mesh_agent_discover_fs.proc_cmdline pid));
    }
  in
  let t =
    Mesh_agent_discover.create ~home
      ~cache_dir:(Result.to_option (Mesh_paths.cache_dir Sys.getenv_opt))
      ~getenv:Sys.getenv_opt
  in
  match Mesh_agent_round.read platform with
  | Error _ -> failwith "process table"
  | Ok table ->
      let view = Mesh_agent_discover.view t table in
      List.iter
        (fun pid ->
          match Mesh_agent_discover.describe t view ~sid:pid with
          | d -> print_endline (Py_json.dumps d)
          | exception Mesh_agent_discover.Describe_failed _ -> print_endline "raised")
        pids;
      Mesh_agent_discover.save_rollout_meta t
