(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type config = { database : string; getenv : string -> string option }

let database_of_cache_file cache_file =
  Filename.concat (Filename.dirname cache_file) "history.sqlite"

let non_empty = function Some "" | None -> None | Some v -> Some v

let executable path =
  match Unix.access path [ Unix.X_OK ] with
  | () -> true
  | exception Unix.Unix_error _ -> false

let enabled c =
  match non_empty (c.getenv "MESH_HISTORY_DB_DISABLE") with
  | Some _ -> false
  | None -> (
      match non_empty (c.getenv "MESH_HISTORY_CMD") with
      | Some command -> executable command
      | None -> true)

let rec mkdir_private dir =
  if not (Sys.file_exists dir) then begin
    mkdir_private (Filename.dirname dir);
    try Unix.mkdir dir 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  end

(* The file exists before SQLite opens it, with the helper's mode (umask 077):
   SQLite gives its -wal and -shm files the database file's mode. *)
let create_private path =
  match
    Unix.openfile path [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_CLOEXEC ] 0o600
  with
  | fd -> Unix.close fd
  | exception Unix.Unix_error _ -> ()

module Make (C : sig
  val config : config
end) =
struct
  type t = {
    protocol : Mesh_history_protocol.t;
    store : Mesh_history_store.t option ref;
    mutable alive : bool;
  }

  type failure = Timeout | Read_timeout | Eof | Io of string | Bad_reply

  let start () =
    if not (enabled C.config) then `No_helper
    else
      let store = ref None in
      let open_store () =
        (try mkdir_private (Filename.dirname C.config.database)
         with Unix.Unix_error _ -> ());
        create_private C.config.database;
        let r = Mesh_history_store.open_ ~path:C.config.database () in
        (match r with Ok s -> store := Some s | Error _ -> ());
        r
      in
      `Started
        { protocol = Mesh_history_protocol.create ~open_store; store; alive = true }

  let alive t = t.alive

  let exchange t ~timeout:_ ~read:_ request =
    if not t.alive then Error Eof
    else
      match
        Mesh_history_protocol.handle_line t.protocol
          (Yojson.Safe.to_string request)
      with
      | exception Out_of_memory -> raise Out_of_memory
      | exception e -> Error (Io (Printexc.to_string e))
      | line -> (
          match Yojson.Safe.from_string line with
          | `Assoc _ as reply -> Ok reply
          | _ | (exception Yojson.Json_error _) -> Error Bad_reply)

  let close t =
    t.alive <- false;
    Option.iter
      (fun s -> try Mesh_history_store.close s with _ -> ())
      !(t.store);
    t.store := None

  let stop = close
  let shutdown = close
end
