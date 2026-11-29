(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type text = Text of string | Too_large | Unreadable | Home_unknown

module type S = sig
  val read_bounded : string -> max_bytes:int -> text
  val read_prefix : string -> max_bytes:int -> string option
end

type t = (module S)

let leading_slashes p =
  if
    String.starts_with ~prefix:"//" p
    && not (String.starts_with ~prefix:"///" p)
  then "//"
  else if String.starts_with ~prefix:"/" p then "/"
  else ""

let pathlib_str p =
  let root = leading_slashes p in
  let parts = Launch_text.path_parts p in
  match (root, parts) with
  | "", [] -> "."
  | root, parts -> root ^ String.concat "/" parts

let normpath p =
  if p = "" then "."
  else
    let root = leading_slashes p in
    let parts = String.split_on_char '/' p in
    let out =
      List.fold_left
        (fun acc part ->
          match part with
          | "" | "." -> acc
          | ".." -> (
              match acc with
              | x :: rest when x <> ".." -> rest
              | _ -> if root <> "" then acc else ".." :: acc)
          | x -> x :: acc)
        [] parts
    in
    let body = String.concat "/" (List.rev out) in
    let r = root ^ body in
    if r = "" then "." else r

(* pathlib's expanduser: only a relative path whose first part starts with ~. *)
let expanduser ~env p =
  let normalized = pathlib_str p in
  if
    leading_slashes normalized <> ""
    || not (String.starts_with ~prefix:"~" normalized)
  then `Path normalized
  else
    let first, rest =
      match String.index_opt normalized '/' with
      | Some i ->
          ( String.sub normalized 0 i,
            String.sub normalized i (String.length normalized - i) )
      | None -> (normalized, "")
    in
    let home =
      if first = "~" then
        match env "HOME" with
        | Some h -> Some h
        | None -> (
            try Some (Unix.getpwuid (Unix.getuid ())).pw_dir
            with Not_found -> None)
      else
        let name = String.sub first 1 (String.length first - 1) in
        try Some (Unix.getpwnam name).pw_dir with Not_found -> None
    in
    match home with
    | None -> `Unknown
    | Some h ->
        let rec rstrip s =
          if String.length s > 0 && s.[String.length s - 1] = '/' then
            rstrip (String.sub s 0 (String.length s - 1))
          else s
        in
        let h = rstrip h in
        let h = if h = "" then "/" else h in
        if String.starts_with ~prefix:"~" h then `Unknown
        else `Path (pathlib_str (h ^ rest))

let with_regular path f =
  match
    Unix.openfile path [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0
  with
  | exception Unix.Unix_error _ -> None
  | fd ->
      Fun.protect
        ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
        (fun () ->
          match Unix.fstat fd with
          | { Unix.st_kind = Unix.S_REG; _ } -> (
              try Some (f fd) with Unix.Unix_error _ -> None)
          | _ -> None
          | exception Unix.Unix_error _ -> None)

let read_upto fd limit =
  let b = Buffer.create 4096 in
  let chunk = Bytes.create 65536 in
  let rec go () =
    if Buffer.length b < limit then
      let k = Unix.read fd chunk 0 (min 65536 (limit - Buffer.length b)) in
      if k > 0 then (
        Buffer.add_subbytes b chunk 0 k;
        go ())
  in
  go ();
  Buffer.contents b

let real ~env : t =
  (module struct
    let read_bounded path ~max_bytes =
      match expanduser ~env path with
      | `Unknown -> Home_unknown
      | `Path p -> (
          match with_regular p (fun fd -> read_upto fd (max_bytes + 1)) with
          | None -> Unreadable
          | Some data ->
              if String.length data > max_bytes then Too_large
              else if String.is_valid_utf_8 data then Text data
              else Unreadable)

    let read_prefix path ~max_bytes =
      with_regular path (fun fd -> read_upto fd max_bytes)
  end)
