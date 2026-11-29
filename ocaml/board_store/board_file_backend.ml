(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids
module J = Yojson.Safe
module State = Board_state
module Store = Mesh_conversation_store

type t = Store_path.t

(* ---- schema: decode once from the file's JSON, encode from the domain ---- *)

exception Corrupt

let required = function Some v -> v | None -> raise Corrupt

let document json = match Board_document.of_json json with Ok d -> d | Error _ -> raise Corrupt
let provenance = function `String s -> required (Provenance.of_string s) | _ -> raise Corrupt
let number json = required (Board_json.number json)

let snapshot json =
  match Board_json.exact_object [ "document"; "provenance"; "at" ] json with
  | None -> raise Corrupt
  | Some get ->
      { State.document = document (get "document"); provenance = provenance (get "provenance");
        at = required (Instant.of_float (number (get "at"))) }

let snapshots = function `List l -> List.map snapshot l | _ -> raise Corrupt

let entry version json : State.entry =
  let legacy_unknown (s : State.snapshot) = { s with State.provenance = Provenance.Legacy_unknown } in
  let created, doc, history, prov =
    match version, Board_json.exact_object [ "created"; "document" ] json with
    | 1, Some get -> (get "created", get "document", [], Provenance.Legacy_unknown)
    | _, _ -> (
        match version, Board_json.exact_object [ "created"; "document"; "history" ] json with
        | 2, Some get ->
            (* v2 attached a snapshot's actor to the write which replaced it. That
               cannot be reconstructed as the state actor: erase rather than
               misattribute every migrated snapshot. *)
            (get "created", get "document", List.map legacy_unknown (snapshots (get "history")),
             Provenance.Legacy_unknown)
        | _, _ -> (
            match version, Board_json.exact_object [ "created"; "document"; "history"; "provenance" ] json with
            | 3, Some get -> (get "created", get "document", snapshots (get "history"), provenance (get "provenance"))
            | _, _ -> raise Corrupt))
  in
  { State.created = required (Created.of_float (number created)); document = document doc;
    history = required (State.History.of_list history); provenance = prov }

let decode text =
  match Mesh_jsonl_value.decode { max_bytes = 1 lsl 30; max_depth = 128; invalid_utf8 = Reject } text with
  | Error _ -> None
  | Ok json -> (
      try
        let get = required (Board_json.exact_object [ "version"; "boards" ] json) in
        let version = match get "version" with `Int ((1 | 2 | 3) as v) -> v | _ -> raise Corrupt in
        match get "boards" with
        | `Assoc boards ->
            let boards =
              List.map (fun (name, e) -> (required (Name.of_string name), entry version e)) boards
            in
            Some (State.of_boards boards, version <> 3)
        | _ -> None
      with Corrupt -> None)

let encode state =
  let snapshot (s : State.snapshot) =
    `Assoc
      [ ("document", Board_document.to_json s.document);
        ("provenance", `String (Provenance.to_string s.provenance)); ("at", `Float (Instant.to_float s.at)) ]
  in
  let entry (e : State.entry) =
    `Assoc
      [ ("created", `Float (Created.to_float e.created)); ("document", Board_document.to_json e.document);
        ("history", `List (List.map snapshot (State.History.to_list e.history)));
        ("provenance", `String (Provenance.to_string e.provenance)) ]
  in
  J.to_string
    (`Assoc
      [ ("version", `Int 3);
        ("boards", `Assoc (List.map (fun (n, e) -> (Name.to_string n, entry e)) (State.to_boards state))) ])

(* ---- locking, reading, quarantine, atomic replacement ---- *)

type _ lock = Held : { path : Store_path.t; source : Store.source; pending : string option ref } -> 'l lock
type 'a scope = { run : 'l. 'l lock -> 'a }

let with_lock path scope =
  let completed = ref false in
  try
    Ok
      (Store.transact ~lock:(Store_path.lock_file path) ~path:(Store_path.to_string path) (fun source ->
           let pending = ref None in
           let result = scope.run (Held { path; source; pending }) in
           completed := true;
           (result, !pending)))
  with Unix.Unix_error _ | Sys_error _ -> Error (if !completed then Board_store.Save_failed else Board_store.Unavailable)

(* Move an unreadable store aside, never over an earlier copy. *)
let quarantine path =
  let file = Store_path.to_string path in
  let rec target n =
    let t = Store_path.corrupt_copy path n in
    if Sys.file_exists t then target (Int64.succ n) else t
  in
  try
    Unix.rename file (target (Int64.of_float (Unix.gettimeofday () *. 1e9)));
    Ok Board_store.(Loaded Reset)
  with Unix.Unix_error _ -> Error Board_store.Corrupt_not_preserved

let load (Held { path; source; _ }) =
  match source with
  | Store.Missing -> Ok Board_store.(Loaded (Current State.empty))
  | Store.Unreadable _ -> quarantine path
  | Store.Contents text -> (
      match decode text with
      | Some (state, false) -> Ok Board_store.(Loaded (Current state))
      | Some (state, true) -> Ok Board_store.(Loaded (Needs_upgrade state))
      | None -> quarantine path)

let save (Held { pending; _ }) state =
  pending := Some (encode state);
  Ok ()
