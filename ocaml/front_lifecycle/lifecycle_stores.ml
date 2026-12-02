(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t
type conf_dir = string

let conf_dir dir = dir
let conf_dir_path dir = dir

let log line =
  print_endline line;
  flush stdout

(* ---------------------------------------------------------------- organize.py *)

module Organize_store = struct
  type t = conf_dir

  let file dir = Filename.concat dir "mesh.json"

  (* organize._lock: one per process, before the file lock *)
  let lock = Process_locks.organize
  let with_lock dir f = Mutex.protect lock (fun () -> Lifecycle_files.with_flock (file dir ^ ".lock") f)
  let read dir = Lifecycle_files.read_text (file dir)

  let set_aside dir ~now =
    (* FILE.replace(FILE.with_name(f"{FILE.name}.corrupt-{int(time.time())}")), OSError ignored *)
    let path = file dir in
    try Unix.rename path (Printf.sprintf "%s.corrupt-%d" path (int_of_float now)) with Unix.Unix_error _ -> ()

  let write dir text = Lifecycle_files.atomic_write (file dir) text
end

module Wall_clock = struct
  let now = Unix.gettimeofday
end

module Organize = Organize_core.Make (Organize_store) (Wall_clock)

(* ---------------------------------------------------------------- respawn.py *)

module Respawn_store = struct
  type t = conf_dir

  let file dir = Filename.concat dir "sessions-snapshot.json"

  (* respawn._lock *)
  let lock = Process_locks.respawn
  let with_lock _ f = Mutex.protect lock f
  let read dir = Lifecycle_files.read_text (file dir)

  let save ~required dir text =
    match Lifecycle_files.atomic_write ~sync_dir:required (file dir) text with
    | Ok () -> Ok ()
    | Error e ->
        (* a read-only config dir must not break the session list *)
        log (Printf.sprintf "respawn: snapshot not written: %s" e);
        Error e

  let write_best_effort dir text = Result.is_ok (save ~required:false dir text)
  let write_required dir text = save ~required:true dir text
end

module Respawn = Respawn_snapshot.Make (Respawn_store)

(* ---------------------------------------------------------------- conversation names *)

type conversation = Result of json | Registry_unreadable

let conversation dir ~op fields =
  let request = `Assoc ((("version", `Int 1) :: ("op", `String op) :: fields) : (string * json) list) in
  match Py_json.dumps ~ensure_ascii:false ~compact:true request with
  | exception e -> Error (Printexc.to_string e)
  | text -> (
      match
        Yojson.Safe.from_string
          (Conversation_protocol.handle ~path:(Filename.concat dir "conversation-names.json") text)
      with
      | exception (Yojson.Json_error _ | Unix.Unix_error _ | Sys_error _ | Invalid_argument _ | Failure _) ->
          Error "mesh-history conversation-name operation failed or helper is incompatible"
      | `Assoc [ ("version", `Int 1); ("error", `String "registry_unreadable") ]
      | `Assoc [ ("error", `String "registry_unreadable"); ("version", `Int 1) ] ->
          log (Printf.sprintf "conversation names: registry unreadable; %s skipped, file preserved" op);
          Ok Registry_unreadable
      | `Assoc [ ("version", _); ("result", result) ] | `Assoc [ ("result", result); ("version", _) ] -> Ok (Result result)
      | _ -> Error "mesh-history conversation-name operation failed or helper is incompatible")
