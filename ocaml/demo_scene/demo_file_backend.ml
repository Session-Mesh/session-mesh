(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Demo_state

type t = { dir : string; scenes : string; catalogs : string; lock : string }
type read = Absent | Text of string | Too_big | Unreadable | Not_private
type tx = { backend : t; mutable open_ : bool }

let of_scenes_path path =
  let scenes = Board_ids.Store_path.to_string path in
  { dir = Filename.dirname scenes; scenes; catalogs = Filename.concat (Filename.dirname scenes) "demo-catalogs.json";
    lock = scenes ^ ".lock" }

(* The BSD flock binding of mesh_worklog: Unix.lockf is a different lock on
   Linux and would not exclude the Python module. *)
external flock_try : Unix.file_descr -> bool = "mesh_worklog_flock_try"

let rec acquire fd = if not (flock_try fd) then (Unix.sleepf 0.005; acquire fd)

let rec mkdir_parents path =
  match Unix.mkdir path 0o777 with
  | () -> ()
  | exception Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  | exception Unix.Unix_error (Unix.ENOENT, _, _) ->
      mkdir_parents (Filename.dirname path);
      mkdir_parents path

let private_stat (st : Unix.stats) ~mode ~directory =
  let kind_ok = if directory then st.st_kind = Unix.S_DIR else st.st_kind = Unix.S_REG && st.st_nlink = 1 in
  kind_ok && st.st_uid = Unix.getuid () && st.st_perm = mode

exception Refused of storage_failure

let prepare t =
  (* mkdir(mode=0o700, parents=True, exist_ok=True) *)
  mkdir_parents (Filename.dirname t.dir);
  (match Unix.mkdir t.dir 0o700 with () -> () | exception Unix.Unix_error (Unix.EEXIST, _, _) -> ());
  if not (private_stat (Unix.lstat t.dir) ~mode:0o700 ~directory:true) then raise (Refused Not_private);
  (* O_NOFOLLOW on the lock: a link is refused; the directory is private *)
  (match Unix.lstat t.lock with
  | { st_kind = Unix.S_LNK; _ } -> raise (Refused Unavailable)
  | _ -> ()
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ());
  let fd = Unix.openfile t.lock [ Unix.O_RDWR; Unix.O_CREAT; Unix.O_CLOEXEC ] 0o600 in
  if not (private_stat (Unix.fstat fd) ~mode:0o600 ~directory:false) then (
    Unix.close fd;
    raise (Refused Not_private));
  fd

let locked t f =
  match prepare t with
  | exception Refused failure -> Error failure
  | exception (Unix.Unix_error _ | Sys_error _) -> Error Unavailable
  | fd -> (
      let tx = { backend = t; open_ = true } in
      let finish () =
        tx.open_ <- false;
        (try Unix.close fd with Unix.Unix_error _ -> ())
      in
      match
        acquire fd;
        f tx
      with
      | result -> finish (); Ok result
      | exception (Unix.Unix_error _ | Sys_error _) -> finish (); Error Unavailable
      | exception e -> finish (); raise e)

let path tx = function Scenes_file -> tx.backend.scenes | Catalog_file -> tx.backend.catalogs

let read_all fd =
  let buf = Buffer.create 4096 in
  let chunk = Bytes.create 65536 in
  let rec go () =
    match Unix.read fd chunk 0 (Bytes.length chunk) with
    | 0 -> ()
    | n ->
        Buffer.add_subbytes buf chunk 0 n;
        if Buffer.length buf <= max_store_bytes then go ()
    | exception Unix.Unix_error (Unix.EINTR, _, _) -> go ()
  in
  go ();
  Buffer.contents buf

let read tx file : read =
  if not tx.open_ then Unreadable
  else
    let p = path tx file in
    match Unix.lstat p with
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Absent
    | exception Unix.Unix_error _ -> Unreadable
    | { st_kind = Unix.S_LNK | Unix.S_DIR; _ } -> Unreadable
    | { st_kind = Unix.S_REG; _ } -> (
        match
          Mesh_safe_file.with_regular p (fun fd st ->
              if not (private_stat st ~mode:0o600 ~directory:false) then Not_private
              else if st.st_size > max_store_bytes then Too_big
              else
                let text = read_all fd in
                if String.length text > max_store_bytes then Too_big else Text text)
        with
        | Ok r -> r
        | Error Mesh_safe_file.Missing -> Absent
        | Error _ -> Unreadable
        | exception Unix.Unix_error _ -> Unreadable)
    | _ -> Not_private

let write tx file text =
  if not tx.open_ then Error ()
  else
    let p = path tx file in
    let tmp = ref None in
    try
      let name, out =
        Filename.open_temp_file ~mode:[ Open_binary ] ~perms:0o600 ~temp_dir:(Filename.dirname p) ("." ^ Filename.basename p ^ ".") ""
      in
      tmp := Some name;
      Fun.protect
        ~finally:(fun () -> close_out_noerr out)
        (fun () ->
          let fd = Unix.descr_of_out_channel out in
          output_string out text;
          flush out;
          Unix.fsync fd;
          Unix.fchmod fd 0o600;
          close_out out);
      Unix.rename name p;
      Ok ()
    with Unix.Unix_error _ | Sys_error _ ->
      Option.iter (fun n -> try Unix.unlink n with Unix.Unix_error _ -> ()) !tmp;
      Error ()
