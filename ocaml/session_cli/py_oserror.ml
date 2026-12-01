(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

[@@@warning "-4"]
(* Unix.error is the system's open set: only the common errors are numbered. *)

let macos = Mesh_platform.platform = Mesh_platform.Macos

let errno = function
  | Unix.EPERM -> Some 1
  | Unix.ENOENT -> Some 2
  | Unix.EIO -> Some 5
  | Unix.ENOMEM -> Some 12
  | Unix.EACCES -> Some 13
  | Unix.ENOTDIR -> Some 20
  | Unix.EISDIR -> Some 21
  | Unix.EMFILE -> Some 24
  | Unix.ENAMETOOLONG -> Some (if macos then 63 else 36)
  | Unix.ELOOP -> Some (if macos then 62 else 40)
  | Unix.EUNKNOWNERR n -> Some n
  | _ -> None

let describe error ~path =
  let message = Unix.error_message error in
  match errno error with
  | Some n ->
      Printf.sprintf "[Errno %d] %s: %s" n message (Mesh_python_text.repr path)
  | None -> Printf.sprintf "%s: %s" message (Mesh_python_text.repr path)

let read_text path =
  match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error (e, _, _) -> Error (describe e ~path)
  | fd ->
      Fun.protect
        ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
        (fun () ->
          let buffer = Buffer.create 256 in
          let chunk = Bytes.create 65536 in
          let rec go () =
            match Unix.read fd chunk 0 (Bytes.length chunk) with
            | 0 -> Ok (Buffer.contents buffer)
            | n ->
                Buffer.add_subbytes buffer chunk 0 n;
                go ()
            | exception Unix.Unix_error (Unix.EINTR, _, _) -> go ()
            | exception Unix.Unix_error (e, _, _) -> Error (describe e ~path)
          in
          go ())
