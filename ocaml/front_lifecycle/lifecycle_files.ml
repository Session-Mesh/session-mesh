(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type read = [ `Missing | `Unreadable | `Text of string ]

(* The BSD flock binding of mesh_worklog: Unix.lockf is a different lock on
   Linux and would not exclude organize.py's writers (mesh-rename,
   mesh-attach -l). *)
external flock_try : Unix.file_descr -> bool = "mesh_worklog_flock_try"

let repr_error = function
  | Unix.Unix_error (e, call, arg) ->
      Printf.sprintf "OSError(%S, %S, %S)" (Unix.error_message e) call arg
  | Sys_error text -> Printf.sprintf "OSError(%S)" text
  | e -> Printexc.to_string e

let read_all fd =
  let buf = Buffer.create 4096 in
  let chunk = Bytes.create 65536 in
  let rec go () =
    match Unix.read fd chunk 0 (Bytes.length chunk) with
    | 0 -> ()
    | n ->
        Buffer.add_subbytes buf chunk 0 n;
        go ()
    | exception Unix.Unix_error (Unix.EINTR, _, _) -> go ()
  in
  go ();
  Buffer.contents buf

let read_text path : read =
  match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> `Missing
  | exception Unix.Unix_error _ -> `Unreadable
  | fd -> (
      match Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> read_all fd) with
      | text -> if String.is_valid_utf_8 text then `Text text else `Unreadable
      | exception Unix.Unix_error _ -> `Unreadable)

let rec mkdir_parents path =
  match Unix.mkdir path 0o777 with
  | () -> ()
  | exception Unix.Unix_error (Unix.EEXIST, _, _) ->
      if not (Sys.is_directory path) then raise (Unix.Unix_error (Unix.EEXIST, "mkdir", path))
  | exception Unix.Unix_error (Unix.ENOENT, _, _) ->
      mkdir_parents (Filename.dirname path);
      mkdir_parents path

let rec write_all fd text off =
  if off < String.length text then
    match Unix.write_substring fd text off (String.length text - off) with
    | n -> write_all fd text (off + n)
    | exception Unix.Unix_error (Unix.EINTR, _, _) -> write_all fd text off

let atomic_write ?(mode = 0o600) ?(sync_dir = false) path text =
  let dir = Filename.dirname path in
  match mkdir_parents dir with
  | exception (Unix.Unix_error _ as e) -> Error (repr_error e)
  | () -> (
      let tmp = ref None in
      try
        (* tempfile.mkstemp: a new file, mode 0600, named after the target *)
        let name, out =
          Filename.open_temp_file ~mode:[ Open_binary ] ~perms:0o600 ~temp_dir:dir
            ("." ^ Filename.basename path ^ ".") ""
        in
        tmp := Some name;
        close_out_noerr out;
        let fd = Unix.openfile name [ Unix.O_WRONLY; Unix.O_TRUNC; Unix.O_CLOEXEC ] 0 in
        Fun.protect
          ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
          (fun () ->
            write_all fd text 0;
            Unix.fsync fd);
        Unix.chmod name mode;
        Unix.rename name path;
        tmp := None;
        if sync_dir then begin
          let dfd = Unix.openfile dir [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
          Fun.protect ~finally:(fun () -> try Unix.close dfd with Unix.Unix_error _ -> ()) (fun () -> Unix.fsync dfd)
        end;
        Ok ()
      with (Unix.Unix_error _ | Sys_error _) as e ->
        Option.iter (fun name -> try Unix.unlink name with Unix.Unix_error _ -> ()) !tmp;
        Error (repr_error e))

let rec acquire fd = if not (flock_try fd) then (Unix.sleepf 0.005; acquire fd)

let with_flock lock_path f =
  match
    mkdir_parents (Filename.dirname lock_path);
    Unix.openfile lock_path [ Unix.O_WRONLY; Unix.O_APPEND; Unix.O_CREAT; Unix.O_CLOEXEC ] 0o666
  with
  | exception (Unix.Unix_error _ | Sys_error _) -> f ()
  | fd ->
      (* closing the descriptor releases the flock *)
      Fun.protect
        ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
        (fun () ->
          acquire fd;
          f ())
