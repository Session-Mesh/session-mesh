(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type backends = { home : unit -> string; blocking : 'a. (unit -> 'a) -> 'a }

(* ---------------------------------------------------------------- the walk *)

(* [str(Path(p))]: empty and "." components dropped, no trailing slash *)
let normalise path =
  let parts =
    List.filter (fun p -> p <> "" && p <> ".") (String.split_on_char '/' path)
  in
  let joined = String.concat "/" parts in
  if String.length path > 0 && path.[0] = '/' then "/" ^ joined
  else if joined = "" then "."
  else joined

let is_dir path =
  match Unix.stat path with
  | st -> st.Unix.st_kind = Unix.S_DIR
  | exception Unix.Unix_error _ -> false

let is_link path =
  match Unix.lstat path with
  | st -> st.Unix.st_kind = Unix.S_LNK
  | exception Unix.Unix_error _ -> false

(* [os.scandir]'s names; an unreadable directory has none (os.walk's
   onerror is None) *)
let entries dir =
  match Unix.opendir dir with
  | exception Unix.Unix_error _ -> []
  | handle ->
      let rec loop acc =
        match Unix.readdir handle with
        | "." | ".." -> loop acc
        | name -> loop (name :: acc)
        | exception (End_of_file | Unix.Unix_error _) -> List.rev acc
      in
      Fun.protect ~finally:(fun () -> Unix.closedir handle) (fun () -> loop [])

let skipped_dirs = [ "node_modules"; "_build"; "target"; "vendor" ]

let ends_with_any kinds name =
  List.exists (fun k -> String.ends_with ~suffix:k name) kinds

(* os.walk(root) top-down, the walk's consumer pruning [dirnames] *)
let walk root ~depth ~kinds found =
  let rec visit dir level =
    let names = entries dir in
    let dirs, files =
      List.partition (fun n -> is_dir (Filename.concat dir n)) names
    in
    let dirs =
      List.filter
        (fun d ->
          not (String.starts_with ~prefix:"." d || List.mem d skipped_dirs))
        dirs
    in
    let dirs = if level >= depth then [] else dirs in
    List.iter
      (fun f ->
        if ends_with_any kinds f then
          let path = dir ^ "/" ^ f in
          match Unix.stat path with
          | st -> found := (st.Unix.st_mtime, path) :: !found
          | exception Unix.Unix_error _ -> ())
      files;
    List.iter
      (fun d ->
        let sub = dir ^ "/" ^ d in
        if not (is_link sub) then visit sub (level + 1))
      dirs
  in
  visit root 0

(* ---------------------------------------------------------------- text *)

(* The code points Python's [os.fsdecode] gives: UTF-8, every byte of an
   ill-formed sequence the lone surrogate U+DC00 + byte. *)
let code_points s =
  let n = String.length s in
  let byte i = Char.code s.[i] in
  let cont i = i < n && byte i land 0xC0 = 0x80 in
  let out = ref [] in
  let i = ref 0 in
  while !i < n do
    let b0 = byte !i in
    let take len cp =
      out := cp :: !out;
      i := !i + len
    in
    if b0 < 0x80 then take 1 b0
    else if b0 >= 0xC2 && b0 <= 0xDF && cont (!i + 1) then
      take 2 (((b0 land 0x1F) lsl 6) lor (byte (!i + 1) land 0x3F))
    else if b0 >= 0xE0 && b0 <= 0xEF && cont (!i + 1) && cont (!i + 2) then
      let cp =
        ((b0 land 0x0F) lsl 12)
        lor ((byte (!i + 1) land 0x3F) lsl 6)
        lor (byte (!i + 2) land 0x3F)
      in
      if cp >= 0x800 && (cp < 0xD800 || cp > 0xDFFF) then take 3 cp
      else take 1 (0xDC00 + b0)
    else if
      b0 >= 0xF0 && b0 <= 0xF4 && cont (!i + 1) && cont (!i + 2) && cont (!i + 3)
    then
      let cp =
        ((b0 land 0x07) lsl 18)
        lor ((byte (!i + 1) land 0x3F) lsl 12)
        lor ((byte (!i + 2) land 0x3F) lsl 6)
        lor (byte (!i + 3) land 0x3F)
      in
      if cp >= 0x10000 && cp <= 0x10FFFF then take 4 cp else take 1 (0xDC00 + b0)
    else take 1 (0xDC00 + b0)
  done;
  List.rev !out

let rec compare_points a b =
  match (a, b) with
  | [], [] -> 0
  | [], _ -> -1
  | _, [] -> 1
  | x :: a', y :: b' -> if x <> y then compare x y else compare_points a' b'

let json_strings paths =
  let b = Buffer.create 256 in
  let u cp = Buffer.add_string b (Printf.sprintf "\\u%04x" cp) in
  let string s =
    Buffer.add_char b '"';
    List.iter
      (fun cp ->
        match cp with
        | 0x22 -> Buffer.add_string b "\\\""
        | 0x5C -> Buffer.add_string b "\\\\"
        | 0x0A -> Buffer.add_string b "\\n"
        | 0x0D -> Buffer.add_string b "\\r"
        | 0x09 -> Buffer.add_string b "\\t"
        | 0x08 -> Buffer.add_string b "\\b"
        | 0x0C -> Buffer.add_string b "\\f"
        | cp when cp >= 0x20 && cp <= 0x7E -> Buffer.add_char b (Char.chr cp)
        | cp when cp > 0xFFFF ->
            let v = cp - 0x10000 in
            u (0xD800 lor (v lsr 10));
            u (0xDC00 lor (v land 0x3FF))
        | cp -> u cp)
      (code_points s);
    Buffer.add_char b '"'
  in
  Buffer.add_char b '[';
  List.iteri
    (fun i p ->
      if i > 0 then Buffer.add_string b ", ";
      string p)
    paths;
  Buffer.add_char b ']';
  Buffer.contents b

let recent_docs ?(limit = 40) home =
  let home = normalise home in
  let found = ref [] in
  List.iter
    (fun (name, depth, kinds) ->
      let root = if home = "/" then "/" ^ name else home ^ "/" ^ name in
      if is_dir root then walk root ~depth ~kinds found)
    [
      ("notes", 4, [ ".html"; ".htm"; ".md"; ".pdf" ]);
      ("dev", 3, [ ".html"; ".htm"; ".pdf" ]);
    ];
  let keyed = List.map (fun (m, p) -> (m, code_points p, p)) !found in
  (* found.sort(reverse=True): by time, then by path, both descending *)
  let sorted =
    List.stable_sort
      (fun (m1, k1, _) (m2, k2, _) ->
        let c = Float.compare m2 m1 in
        if c <> 0 then c else compare_points k2 k1)
      keyed
  in
  List.filteri (fun i _ -> i < limit) (List.map (fun (_, _, p) -> p) sorted)

(* ---------------------------------------------------------------- the route *)

let docs b _owner (_ : Route_handler.context) =
  let home = b.home () in
  let paths = b.blocking (fun () -> recent_docs home) in
  Json_api.respond (Json_api.json_response 200 (json_strings paths))

let routes b = Route_handler.[ Native (Route_registry.get_api_docs, docs b) ]

let real_backends ~getenv =
  {
    home =
      (fun () ->
        match getenv "HOME" with
        | Some h -> h
        | None -> (Unix.getpwuid (Unix.getuid ())).Unix.pw_dir);
    blocking = (fun f -> Eio_unix.run_in_systhread ~label:"recent-docs" f);
  }
