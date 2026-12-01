(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type filename = Path of string | Fd of int

type t = {
  error : Unix.error;
  filename : filename option;
  filename2 : string option;
}

let make ?filename2 error filename =
  { error; filename = Some (Path filename); filename2 }

let of_fd error fd = { error; filename = Some (Fd fd); filename2 = None }
let strerror t = Unix.error_message t.error
let is e t = t.error = e

let errno t =
  match t.error with
  | Unix.EPERM -> 1
  | ENOENT -> 2
  | ESRCH -> 3
  | EINTR -> 4
  | EIO -> 5
  | ENXIO -> 6
  | E2BIG -> 7
  | ENOEXEC -> 8
  | EBADF -> 9
  | ECHILD -> 10
  | EAGAIN -> 11
  | ENOMEM -> 12
  | EACCES -> 13
  | EFAULT -> 14
  | EBUSY -> 16
  | EEXIST -> 17
  | EXDEV -> 18
  | ENODEV -> 19
  | ENOTDIR -> 20
  | EISDIR -> 21
  | EINVAL -> 22
  | ENFILE -> 23
  | EMFILE -> 24
  | ENOTTY -> 25
  | EFBIG -> 27
  | ENOSPC -> 28
  | ESPIPE -> 29
  | EROFS -> 30
  | EMLINK -> 31
  | EPIPE -> 32
  | EDOM -> 33
  | ERANGE -> 34
  | EDEADLK -> 35
  | ENAMETOOLONG -> 36
  | ENOLCK -> 37
  | ENOSYS -> 38
  | ENOTEMPTY -> 39
  | ELOOP -> 40
  | EWOULDBLOCK -> 11
  | EOVERFLOW -> 75
  | ENOTSOCK -> 88
  | EOPNOTSUPP -> 95
  | ECONNREFUSED -> 111
  | ETIMEDOUT -> 110
  | EUNKNOWNERR n -> n
  | EINPROGRESS | EALREADY | EDESTADDRREQ | EMSGSIZE | EPROTOTYPE | ENOPROTOOPT
  | EPROTONOSUPPORT | ESOCKTNOSUPPORT | EPFNOSUPPORT | EAFNOSUPPORT | EADDRINUSE
  | EADDRNOTAVAIL | ENETDOWN | ENETUNREACH | ENETRESET | ECONNABORTED
  | ECONNRESET | ENOBUFS | EISCONN | ENOTCONN | ESHUTDOWN | ETOOMANYREFS
  | EHOSTDOWN | EHOSTUNREACH ->
      (* Socket errors: not raised by the file calls of the launch helpers. *)
      0

let to_string t =
  let head = Printf.sprintf "[Errno %d] %s" (errno t) (strerror t) in
  let repr = function
    | Path f -> Launch_settings.python_repr f
    | Fd n -> string_of_int n
  in
  match (t.filename, t.filename2) with
  | Some f, Some f2 ->
      Printf.sprintf "%s: %s -> %s" head (repr f)
        (Launch_settings.python_repr f2)
  | Some f, None -> Printf.sprintf "%s: %s" head (repr f)
  | None, _ -> head

let class_name t =
  match t.error with
  | Unix.EACCES | EPERM -> "PermissionError"
  | ENOENT -> "FileNotFoundError"
  | EEXIST -> "FileExistsError"
  | ENOTDIR -> "NotADirectoryError"
  | EISDIR -> "IsADirectoryError"
  | EAGAIN | EWOULDBLOCK | EALREADY | EINPROGRESS -> "BlockingIOError"
  | ECHILD -> "ChildProcessError"
  | EPIPE | ESHUTDOWN -> "BrokenPipeError"
  | ECONNABORTED -> "ConnectionAbortedError"
  | ECONNREFUSED -> "ConnectionRefusedError"
  | ECONNRESET -> "ConnectionResetError"
  | EINTR -> "InterruptedError"
  | ESRCH -> "ProcessLookupError"
  | ETIMEDOUT -> "TimeoutError"
  | _ -> "OSError"
