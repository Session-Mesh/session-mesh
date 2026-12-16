(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Lh_types

module Reach = struct
  type t = (string * string) list

  let to_list t = t
end

let is_abs s = String.length s > 0 && s.[0] = '/'

let mesh_reach_env (c : config) =
  [
    ("MESH_CONF_DIR", Abs_path.to_string c.conf_dir);
    ("MESH_PORT", Port.to_string c.port);
  ]
  @ List.filter_map
      (fun name ->
        match Env.find c.process_env name with
        | Some v when v <> "" && is_abs v -> Some (name, v)
        | Some _ | None -> None)
      [ "MESH_MCP_TRACE_JOURNAL"; "MESH_MCP_TRACE_PLUGIN" ]

type server = {
  name : Server_name.t;
  command : string;
  args : string list;
  env : (string * string) list;
  identity_env : string list;
}

let kind_of (sys : Lh_sys.t) p =
  match sys.stat p with Ok s -> Some s.kind | Error _ -> None

let is_file sys p = kind_of sys p = Some Lh_sys.Regular
let is_dir sys p = kind_of sys p = Some Lh_sys.Directory
let exists sys p = kind_of sys p <> None

let is_symlink (sys : Lh_sys.t) p =
  match sys.lstat p with
  | Ok { kind = Symlink; _ } -> true
  | Ok _ | Error _ -> false

let is_executable (sys : Lh_sys.t) p = is_file sys p && sys.access_x p

let mesh_servers (c : config) agent ~reach ~bridge =
  let board =
    match bridge with Some b -> b | None -> Launch_install.board c.install
  in
  if not (is_executable c.sys board) then []
  else
    let reach = Option.value ~default:[] reach in
    let work = Launch_install.work c.install in
    {
      name = Board;
      command = board;
      args = [];
      env = reach;
      identity_env = [ "MESH_SESSION_TOKEN" ];
    }
    ::
    ((if Launch_install.notes_enabled c.install then
        [ { name = Notes; command = board; args = [ "--notes" ]; env = reach;
            identity_env = [ "MESH_SESSION_TOKEN" ] } ]
      else [])
    @ if is_executable c.sys work then
       [
         {
           name = Work;
           command = work;
           args = [];
           env =
             ("WL_AGENT", Launch_agent.Agent.to_string agent)
             ::
             (match List.assoc_opt "MESH_MCP_TRACE_JOURNAL" reach with
             | Some v when v <> "" -> [ ("MESH_MCP_TRACE_JOURNAL", v) ]
             | Some _ | None -> []);
           identity_env = [ "MESH_SESSION"; "WL_HOME" ];
         };
       ]
     else [])

let path_join a b = Launch_fs.pathlib_str (a ^ "/" ^ b)

let os_path_join a b =
  if a = "" then b
  else if a.[String.length a - 1] = '/' then a ^ b
  else a ^ "/" ^ b

let abspath (sys : Lh_sys.t) p =
  Launch_fs.normpath (if is_abs p then p else os_path_join (sys.getcwd ()) p)

let which sys name ~path =
  if path = "" then None
  else
    let rec go seen = function
      | [] -> None
      | dir :: rest ->
          if List.mem dir seen then go seen rest
          else
            let candidate = os_path_join dir name in
            if
              exists sys candidate && sys.access_x candidate
              && not (is_dir sys candidate)
            then Some candidate
            else go (dir :: seen) rest
    in
    go [] (String.split_on_char ':' path)

let parent p =
  let p = Launch_fs.pathlib_str p in
  match String.rindex_opt p '/' with
  | None -> "."
  | Some 0 -> "/"
  | Some i -> Launch_fs.pathlib_str (String.sub p 0 i)

let rec mkdir_p (sys : Lh_sys.t) path mode ~parents ~exist_ok =
  match sys.mkdir path mode with
  | Ok () -> Ok ()
  | Error e when Lh_os_error.is Unix.ENOENT e ->
      let up = parent path in
      if (not parents) || up = Launch_fs.pathlib_str path then Error e
      else
        Result.bind (mkdir_p sys up 0o777 ~parents:true ~exist_ok:true)
          (fun () -> mkdir_p sys path mode ~parents:false ~exist_ok)
  | Error e -> if exist_ok && is_dir sys path then Ok () else Error e

let rec dict (v : Yojson.Safe.t) : Yojson.Safe.t =
  match v with
  | `Assoc fields ->
      `Assoc
        (List.fold_left
           (fun acc (k, x) ->
             let x = dict x in
             if List.mem_assoc k acc then
               List.map (fun (k', y) -> if k' = k then (k', x) else (k', y)) acc
             else acc @ [ (k, x) ])
           [] fields)
  | `List l -> `List (List.map dict l)
  | other -> other

let set k v fields =
  if List.mem_assoc k fields then
    List.map (fun (k', x) -> if k' = k then (k', v) else (k', x)) fields
  else fields @ [ (k, v) ]

let dumps v = Py_json.dumps ~compact:true v

let ignorable e =
  List.exists
    (fun x -> Lh_os_error.is x e)
    Unix.[ ENOENT; ENOTDIR; EBADF; ELOOP ]

let pl_test get pred p =
  match get p with
  | Ok s -> Ok (pred s)
  | Error e when ignorable e -> Ok false
  | Error e -> Error e

let pl_exists (sys : Lh_sys.t) = pl_test sys.stat (fun _ -> true)

let pl_is_dir (sys : Lh_sys.t) =
  pl_test sys.stat (fun (s : Lh_sys.stat) -> s.kind = Directory)

let pl_is_symlink (sys : Lh_sys.t) =
  pl_test sys.lstat (fun (s : Lh_sys.stat) -> s.kind = Symlink)

let tmp_max = 10000

let mkdtemp (sys : Lh_sys.t) ~dir ~prefix =
  let rec attempt n =
    let path = os_path_join dir (prefix ^ sys.candidate_name ()) in
    match sys.mkdir path 0o700 with
    | Ok () -> Ok (abspath sys path)
    | Error e when Lh_os_error.is Unix.EEXIST e && n > 1 -> attempt (n - 1)
    | Error e -> Error e
  in
  attempt tmp_max

let mkstemp_write (sys : Lh_sys.t) ~dir ~prefix ~suffix ~perm data =
  let rec attempt n =
    let path = os_path_join dir (prefix ^ sys.candidate_name () ^ suffix) in
    match sys.write_new path ~perm data with
    | Ok () -> Ok (abspath sys path)
    | Error e when Lh_os_error.is Unix.EEXIST e && n > 1 -> attempt (n - 1)
    | Error e -> Error e
  in
  attempt tmp_max
