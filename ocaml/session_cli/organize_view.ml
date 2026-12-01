(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let read_file path =
  match Py_oserror.read_text path with
  | Ok text -> if String.is_valid_utf_8 text then `Text text else `Unreadable
  | Error _ -> (
      match Unix.stat path with
      | exception Unix.Unix_error (Unix.ENOENT, _, _) -> `Missing
      | _ | (exception Unix.Unix_error _) -> `Unreadable)

let rec mkdir_p dir =
  if dir <> "/" && dir <> "." && not (Sys.file_exists dir) then begin
    mkdir_p (Filename.dirname dir);
    try Unix.mkdir dir 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  end

(* organize._locked: the lock file is opened for appending and flock'ed; any failure to get it
   means reading without the lock (a read-only configuration directory still reads). *)
let with_lock ~conf_dir f =
  let lock = Filename.concat conf_dir "mesh.json.lock" in
  match
    mkdir_p conf_dir;
    Unix.openfile lock
      [ Unix.O_WRONLY; Unix.O_APPEND; Unix.O_CREAT; Unix.O_CLOEXEC ]
      0o666
  with
  | exception (Unix.Unix_error _ | Sys_error _) -> f ()
  | fd ->
      Fun.protect
        ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
        (fun () ->
          (try Terminal.lock_exclusive fd with Unix.Unix_error _ -> ());
          f ())

let load ~conf_dir ~now =
  let file = Filename.concat conf_dir "mesh.json" in
  with_lock ~conf_dir (fun () ->
      match Organize_core.load (read_file file) with
      | Organize_core.Fresh data | Valid data -> data
      | Corrupt ->
          (try
             Unix.rename file
               (Printf.sprintf "%s.corrupt-%d" file (int_of_float (now ())))
           with Unix.Unix_error _ -> ());
          Organize_core.empty)

type shown = { label : string option; folder : string option }

let shown (data : Organize_core.data) name =
  let view = Organize_core.view_of data [] in
  match List.assoc_opt name view.view_sessions with
  | None -> { label = None; folder = None }
  | Some meta ->
      let text v = if Py_value.truthy v then Some (Py_value.str v) else None in
      { label = text meta.label; folder = text meta.folder }

let entries_are_objects (data : Organize_core.data) =
  List.for_all
    (fun (_, entry) -> match entry with `Assoc _ -> true | _ -> false)
    data.sessions
