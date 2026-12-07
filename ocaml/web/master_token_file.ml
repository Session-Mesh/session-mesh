(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let file_name = "token"

let token_urlsafe bytes =
  Base64.encode_string ~pad:false ~alphabet:Base64.uri_safe_alphabet bytes

let urandom n =
  In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n)

let describe path error = Printf.sprintf "%s: %s" path (Unix.error_message error)

(* [random] reads /dev/urandom by default: an open or read failure, or a short
   read, becomes an [Error] rather than an exception out of [ensure] *)
let cannot_create message = Error ("cannot create the token: " ^ message)
let short_random = "the random source ended before enough bytes"

(* pathlib's mkdir(mode=0o700, parents=True, exist_ok=True): the parents at
   the default mode, the last directory at 0700 *)
let rec make_directory ?(mode = 0o777) directory =
  if not (Sys.file_exists directory) then (
    let parent = Filename.dirname directory in
    if parent <> directory then make_directory parent;
    try Unix.mkdir directory mode
    with Unix.Unix_error (Unix.EEXIST, _, _) -> ())

let lexists path =
  match Unix.lstat path with
  | _ -> true
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> false

let rec write_all fd text offset =
  if offset < String.length text then
    let written =
      Unix.write_substring fd text offset (String.length text - offset)
    in
    write_all fd text (offset + written)

(* A new file beside [path], created exclusively at 0600. *)
let rec create_temporary ~random path attempts =
  let suffix = token_urlsafe (random 6) in
  let temporary =
    Filename.concat (Filename.dirname path)
      (Printf.sprintf ".%s.%s" (Filename.basename path) suffix)
  in
  match
    Unix.openfile temporary
      [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
      0o600
  with
  | fd -> (temporary, fd)
  | exception Unix.Unix_error (Unix.EEXIST, _, _) when attempts > 1 ->
      create_temporary ~random path (attempts - 1)

(* fsutil.atomic_create: written whole to a temporary file, flushed, then
   linked under the name; an existing file is left untouched *)
let atomic_create ~random path text =
  match create_temporary ~random path 16 with
  | exception Unix.Unix_error (error, _, _) -> Error (describe path error)
  | exception Sys_error message -> cannot_create message
  | exception End_of_file -> cannot_create short_random
  | temporary, fd ->
      Fun.protect
        ~finally:(fun () ->
          try Unix.unlink temporary with Unix.Unix_error _ -> ())
        (fun () ->
          match
            Fun.protect
              ~finally:(fun () -> Unix.close fd)
              (fun () ->
                write_all fd text 0;
                Unix.fsync fd;
                Unix.fchmod fd 0o600);
            Unix.link temporary path
          with
          | () -> Ok ()
          | exception Unix.Unix_error (Unix.EEXIST, _, _) -> Ok ()
          | exception Unix.Unix_error (error, _, _) ->
              Error (describe path error))

let ensure ?(random = urandom) ~warn conf_dir =
  let path = Filename.concat conf_dir file_name in
  match make_directory ~mode:0o700 conf_dir with
  | exception Unix.Unix_error (error, _, _) -> Error (describe conf_dir error)
  | () -> (
      let created =
        match lexists path with
        | exception Unix.Unix_error (error, _, _) -> Error (describe path error)
        | true -> Ok ()
        | false -> (
            match token_urlsafe (random 24) with
            | exception Sys_error message -> cannot_create message
            | exception End_of_file -> cannot_create short_random
            | token -> atomic_create ~random path (token ^ "\n"))
      in
      match created with
      | Error _ as e -> e
      | Ok () ->
          List.iter
            (fun (target, mode) ->
              try Unix.chmod target mode
              with Unix.Unix_error (error, _, _) ->
                warn
                  (Printf.sprintf "cannot set mode 0o%o on %s (%s)" mode target
                     (Unix.error_message error)))
            [ (conf_dir, 0o700); (path, 0o600) ];
          Ok ())
