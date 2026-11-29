(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type root = string

let root dir =
  match Unix.realpath dir with
  | path -> Ok path
  | exception Unix.Unix_error (e, _, _) ->
      Error (Printf.sprintf "%s: %s" dir (Unix.error_message e))

let root_path r = r

(* server.py's constants, verbatim. *)
let index_csp =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
   img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-src \
   'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; \
   frame-ancestors 'none'; form-action 'self'"

let login_csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; \
   object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action \
   'self'"

let board_csp =
  "default-src 'self'; base-uri 'none'; connect-src 'self'; font-src 'self'; \
   frame-src 'none'; img-src 'self' blob: data:; script-src 'self'; style-src \
   'self' 'unsafe-inline'; worker-src blob:; object-src 'none'; \
   frame-ancestors 'self'; form-action 'none'"

let static_csp =
  "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors \
   'none'; sandbox"

(* posixpath.normpath of an absolute path, as segments: empty and "."
   segments dropped, ".." removes the previous one (none above the root). *)
let normalise segments =
  List.fold_left
    (fun acc s ->
      match s with
      | "" | "." -> acc
      | ".." -> ( match acc with [] -> [] | _ :: rest -> rest)
      | s -> s :: acc)
    [] segments
  |> List.rev

let prefix = "/static/"

let strip_slashes s =
  let n = String.length s in
  let i = ref 0 and j = ref n in
  while !i < n && s.[!i] = '/' do
    incr i
  done;
  while !j > !i && s.[!j - 1] = '/' do
    decr j
  done;
  String.sub s !i (!j - !i)

let for_path root path =
  let p = String.length prefix in
  if String.length path < p || String.sub path 0 p <> prefix then None
  else
    let rest = strip_slashes (String.sub path p (String.length path - p)) in
    let segments = String.split_on_char '/' in
    let resolved = normalise (segments root @ segments rest) in
    let file name = normalise (segments root @ [ name ]) in
    Some
      (if resolved = file "board.html" then board_csp
       else if resolved = file "index.html" then index_csp
       else if resolved = file "login.html" then login_csp
       else static_csp)
