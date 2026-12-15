(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

  let euid = Unix.geteuid

  let stat path =
    match Unix.stat path with
    | s -> Ok { Account_context.uid = s.Unix.st_uid; dev = s.st_dev; ino = s.st_ino; is_dir = s.st_kind = Unix.S_DIR }
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Error Account_context.Not_found
    | exception Unix.Unix_error _ -> Error Account_context.Other

  let read path ~max =
    match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Error Account_context.Not_found
    | exception Unix.Unix_error _ -> Error Account_context.Other
    | fd ->
        Fun.protect
          ~finally:(fun () -> Unix.close fd)
          (fun () ->
            let b = Buffer.create 4096 and chunk = Bytes.create 65536 in
            let rec loop () =
              if Buffer.length b >= max then Ok (Buffer.contents b)
              else
                match Unix.read fd chunk 0 (min 65536 (max - Buffer.length b)) with
                | 0 -> Ok (Buffer.contents b)
                | k ->
                    Buffer.add_subbytes b chunk 0 k;
                    loop ()
                | exception Unix.Unix_error _ -> Error Account_context.Other
            in
            loop ())

  let list_dir path =
    match Sys.readdir path with names -> Ok (Array.to_list names) | exception Sys_error _ -> Error Account_context.Other
