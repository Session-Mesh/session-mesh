(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let rec mkdir_p dir =
  if not (Sys.file_exists dir) then (
    let parent = Filename.dirname dir in
    if parent <> dir then mkdir_p parent;
    try Unix.mkdir dir 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ())

let read_all path =
  match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> `Missing
  | exception Unix.Unix_error _ -> `Unreadable
  | fd -> (
      let buf = Buffer.create 4096 and chunk = Bytes.create 65536 in
      let rec loop () =
        let n = Unix.read fd chunk 0 (Bytes.length chunk) in
        if n > 0 then (
          Buffer.add_subbytes buf chunk 0 n;
          loop ())
      in
      match loop () with
      | () ->
          Unix.close fd;
          `Contents (Buffer.contents buf)
      | exception Unix.Unix_error _ ->
          Unix.close fd;
          `Unreadable)

let write_atomic ?(sync_dir = false) path text =
  let dir = Filename.dirname path in
  mkdir_p dir;
  let tmp =
    Filename.temp_file ~temp_dir:dir ("." ^ Filename.basename path ^ ".") ""
  in
  try
    let fd =
      Unix.openfile tmp [ Unix.O_WRONLY; Unix.O_TRUNC; Unix.O_CLOEXEC ] 0o600
    in
    (try
       let b = Bytes.unsafe_of_string text in
       let rec go off =
         if off < Bytes.length b then
           go (off + Unix.write fd b off (Bytes.length b - off))
       in
       go 0;
       Unix.fsync fd
     with e ->
       Unix.close fd;
       raise e);
    Unix.close fd;
    Unix.chmod tmp 0o600;
    Unix.rename tmp path;
    if sync_dir then
      let d = Unix.openfile dir [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
      Fun.protect ~finally:(fun () -> Unix.close d) (fun () -> Unix.fsync d)
  with e ->
    (try Unix.unlink tmp with Unix.Unix_error _ -> ());
    raise e
