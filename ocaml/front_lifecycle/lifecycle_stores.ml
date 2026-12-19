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
  let intents_file dir = Filename.concat dir "sessions-ordinary-intents.json"

  (* Older snapshot writers keep the nonce and bound birth but discard newer
     marker fields. Keep those fields separately, keyed by the exact offer and
     nonce, so a later server can recover the same ordinary operation. *)
  let member key = function `Assoc xs -> Option.value ~default:`Null (List.assoc_opt key xs) | _ -> `Null
  let fields = function `Assoc xs -> xs | _ -> []
  let put key value xs = (key, value) :: List.remove_assoc key xs
  let ordinary row =
    match member "restoring" row with
    | `Assoc _ as marker when member "ordinary_resumed" marker <> `Null || member "ordinary_org_state" marker <> `Null -> true
    | _ -> false

  let intents text =
    let snapshot = Yojson.Safe.from_string text in
    match member "lost" snapshot with
    | `List rows -> `List (List.filter ordinary rows |> List.map (fun row ->
        `Assoc [ ("name", member "name" row); ("created", member "created" row);
                 ("restoring", member "restoring" row) ]))
    | _ -> `List []

  let overlay text saved =
    let snapshot = Yojson.Safe.from_string text in
    let records = match Yojson.Safe.from_string saved with `List rows -> rows | _ -> failwith "invalid restore intents" in
    if not (List.for_all Respawn_snapshot.valid_intent_row records) then failwith "invalid restore intent";
    let merge row =
      let marker = member "restoring" row in
      let matching old = member "name" old = member "name" row
        && Lifecycle_py.equal (member "created" old) (member "created" row)
        && member "nonce" (member "restoring" old) <> `Null
        && member "nonce" (member "restoring" old) = member "nonce" marker in
      match marker, List.filter matching records with
      | `Assoc current, [ old ] ->
          let previous = fields (member "restoring" old) in
          let old_created = member "created" (member "restoring" old) in
          let current_created = member "created" marker in
          if old_created <> `Null && current_created <> `Null && not (Lifecycle_py.equal old_created current_created) then
            failwith "restore birth changed";
          let old_target = member "target_name" (member "restoring" old) in
          let current_target = member "target_name" marker in
          if old_target <> `Null && current_target <> `Null && old_target <> current_target then
            failwith "restore target changed";
          let combined = List.fold_left (fun acc (k, v) -> put k v acc) current previous in
          let combined =
            if member "ordinary_prepared" marker = `Bool false
               || member "ordinary_prepared" (member "restoring" old) = `Bool false
            then put "ordinary_prepared" (`Bool false) combined else combined in
          `Assoc (put "restoring" (`Assoc combined) (fields row))
      | _, [] -> row
      | _ -> failwith "ambiguous restore intents"
    in
    match snapshot, member "lost" snapshot with
    | `Assoc xs, `List rows -> Yojson.Safe.to_string (`Assoc (put "lost" (`List (List.map merge rows)) xs))
    | _ -> text

  (* respawn._lock *)
  let lock = Process_locks.respawn
  let with_lock _ f = Mutex.protect lock f
  let read dir =
    match Lifecycle_files.read_text (file dir), Lifecycle_files.read_text (intents_file dir) with
    | (`Missing | `Unreadable) as snapshot, _ -> snapshot
    | snapshot, `Missing -> snapshot
    | _, `Unreadable -> log "respawn: ordinary restore intents unreadable"; `Unreadable
    | `Text text, `Text saved ->
        (try `Text (overlay text saved) with Yojson.Json_error _ | Failure _ ->
          log "respawn: ordinary restore intents malformed"; `Unreadable)

  let save ~required dir text =
    match Lifecycle_files.atomic_write ~sync_dir:required (file dir) text with
    | Ok () -> Ok ()
    | Error e ->
        (* a read-only config dir must not break the session list *)
        log (Printf.sprintf "respawn: snapshot not written: %s" e);
        Error e

  let write_best_effort dir text =
    match save ~required:false dir text with
    | Error _ -> false
    | Ok () ->
        (* Only prune the companion after the snapshot removal is durable. *)
        (match Lifecycle_files.read_text (intents_file dir) with
        | `Missing | `Unreadable -> ()
        | `Text old ->
            let updated = intents text in
            let changed = try Yojson.Safe.from_string old <> updated with Yojson.Json_error _ -> false in
            if changed && Result.is_ok (save ~required:true dir text) then
              (match Lifecycle_files.atomic_write ~sync_dir:true (intents_file dir) (Yojson.Safe.to_string updated) with
              | Ok () -> () | Error e -> log (Printf.sprintf "respawn: ordinary restore intents not pruned: %s" e)));
        true
  let write_required dir text =
    let updated = match intents text with `List rows -> rows | _ -> [] in
    let same a b = member "name" a = member "name" b && Lifecycle_py.equal (member "created" a) (member "created" b)
      && member "nonce" (member "restoring" a) = member "nonce" (member "restoring" b) in
    let previous = match Lifecycle_files.read_text (intents_file dir) with
      | `Missing -> []
      | `Text old -> (match Yojson.Safe.from_string old with `List rows -> rows | _ -> failwith "invalid restore intents")
      | `Unreadable -> failwith "unreadable restore intents" in
    let retained = updated @ List.filter (fun row -> not (List.exists (same row) updated)) previous in
    if retained = [] then save ~required:true dir text else
    match Lifecycle_files.atomic_write ~sync_dir:true (intents_file dir) (Yojson.Safe.to_string (`List retained)) with
    | Error e -> log (Printf.sprintf "respawn: snapshot not written: %s" e); Error e
    | Ok () -> (match save ~required:true dir text with
        | Error _ as error -> error
        | Ok () ->
            if retained <> updated then
              (match Lifecycle_files.atomic_write ~sync_dir:true (intents_file dir) (Yojson.Safe.to_string (`List updated)) with
              | Ok () -> () | Error e -> log (Printf.sprintf "respawn: ordinary restore intents not pruned: %s" e));
            Ok ())
end

module Respawn = Respawn_snapshot.Make (Respawn_store)

(* ---------------------------------------------------------------- conversation names *)

type conversation = Result of json | Registry_unreadable

(* fsutil.conversation_request: in process, or the MESH_MESH_HISTORY_CMD helper *)
let conversation dir ~op fields =
  let request = `Assoc ((("version", `Int 1) :: ("op", `String op) :: fields) : (string * json) list) in
  match Mesh_native_frame.conversation ~conf_dir:dir request with
  | Error e -> Error e
  | Ok reply -> (
      match reply with
      | `Assoc [ ("version", `Int 1); ("error", `String "registry_unreadable") ]
      | `Assoc [ ("error", `String "registry_unreadable"); ("version", `Int 1) ] ->
          log (Printf.sprintf "conversation names: registry unreadable; %s skipped, file preserved" op);
          Ok Registry_unreadable
      | `Assoc [ ("version", _); ("result", result) ] | `Assoc [ ("result", result); ("version", _) ] -> Ok (Result result)
      | _ -> Error Mesh_native_frame.conversation_failed)
