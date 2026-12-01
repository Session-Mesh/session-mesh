(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* _darwin_user_temp_dir: getconf's answer when absolute *)
let darwin_user_temp_dir () =
  match
    let ic =
      Unix.open_process_args_in "/usr/bin/getconf"
        [| "getconf"; "DARWIN_USER_TEMP_DIR" |]
    in
    let out = In_channel.input_all ic in
    (Unix.close_process_in ic, out)
  with
  | Unix.WEXITED 0, out ->
      let named = String.trim out in
      if String.length named > 0 && named.[0] = '/' then Some named else None
  | (Unix.WEXITED _ | Unix.WSIGNALED _ | Unix.WSTOPPED _), _ -> None
  | exception (Unix.Unix_error _ | Sys_error _) -> None

let create ~hub ~history ~fs ~clock ~mgr ~getenv ~install_dir ~static_dir
    ~conf_dir =
  let ( let* ) = Result.bind in
  let* token = Front_auth.read_token (Filename.concat conf_dir "token") in
  let files = G3_routes.read_files ~static_dir in
  Result.iter_error
    (fun m -> prerr_endline ("mesh-web: view pages unavailable: " ^ m))
    files;
  let home =
    match getenv "HOME" with
    | Some h -> h
    | None -> (Unix.getpwuid (Unix.getuid ())).pw_dir
  in
  let log line = print_endline line in
  let private_tmp =
    match View_policy.platform with
    | View_policy.Darwin ->
        View_policy.private_tmpdir ~named:(darwin_user_temp_dir ())
          ~roots:[ home; "/tmp" ] ()
    | View_policy.Linux | View_policy.Other -> None
  in
  let policy =
    View_policy.configure ~home ~conf_dir ~env:getenv ?private_tmp ~log
      ~store_owner:false ()
  in
  let installation = { Mesh_work_api.getenv; home; install_dir } in
  let command =
    match Mesh_work_api.helper_command installation "mesh-platform" with
    | Ok found -> found
    | Error `Not_absolute -> None
  in
  let g3 = ref None in
  let apply folders =
    match !g3 with
    | Some g3 ->
        G3_routes.with_policy g3 (fun p ->
            View_policy.deny_account_files p folders)
    | None -> View_policy.deny_account_files policy folders
  in
  let accounts =
    View_accounts.create ~hub ~history ~conf_dir
      ~list_accounts:
        (View_accounts.run_program ~mgr ~clock ~command
           ~env:(Mesh_work_api.child_env ~getenv)
           ~conf_dir)
      ~apply ~sleep:(Eio.Time.sleep clock) ~log
  in
  let t = G3_routes.create ~policy ~token ~accounts ~static_dir ~files ~fs in
  g3 := Some t;
  Ok t
