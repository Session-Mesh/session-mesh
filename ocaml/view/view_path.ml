(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type lexical
type resolved
type 'kind t = string

let to_string p = p
let has_nul s = String.contains s '\000'
let is_absolute s = String.length s > 0 && s.[0] = '/'

(* The root pathlib and normpath keep: "//" exactly, otherwise one "/". *)
let anchor_of s =
  let n = String.length s in
  if n >= 2 && s.[0] = '/' && s.[1] = '/' && (n = 2 || s.[2] <> '/') then "//"
  else if n >= 1 && s.[0] = '/' then "/"
  else ""

let components s =
  String.split_on_char '/' s |> List.filter (fun c -> c <> "" && c <> ".")

let pathlib s =
  let anchor = anchor_of s in
  match (anchor, components s) with
  | "", [] -> "."
  | anchor, comps -> anchor ^ String.concat "/" comps

let normpath s =
  if s = "" then "."
  else
    let anchor = anchor_of s in
    let rec fold acc = function
      | [] -> List.rev acc
      | ".." :: rest -> (
          match acc with
          | top :: up when top <> ".." -> fold up rest
          | _ when anchor <> "" -> fold acc rest
          | _ -> fold (".." :: acc) rest)
      | c :: rest -> fold (c :: acc) rest
    in
    let path = anchor ^ String.concat "/" (fold [] (components s)) in
    if path = "" then "." else path

(* os.path.join: a base that already ends in "/" gets no second one *)
let join_text a b =
  if is_absolute b then b
  else if a = "" || a.[String.length a - 1] = '/' then a ^ b
  else a ^ "/" ^ b
let lexical ~cwd p = pathlib (normpath (join_text cwd p))
let as_lexical p = p

let parts_of p = (anchor_of p, components p)

let rebuild anchor comps =
  match (anchor, comps) with "", [] -> "." | _ -> anchor ^ String.concat "/" comps

let parents p =
  let anchor, comps = parts_of p in
  let rec drop_last = function
    | [] | [ _ ] -> []
    | x :: rest -> x :: drop_last rest
  in
  let rec go comps acc =
    match comps with
    | [] -> List.rev acc
    | _ ->
        let up = drop_last comps in
        go up (rebuild anchor up :: acc)
  in
  go comps []

let parent p = match parents p with [] -> p | first :: _ -> first

let name p =
  match List.rev (components p) with [] -> "" | last :: _ -> last

let suffix name =
  let n = String.length name in
  match String.rindex_opt name '.' with
  | Some i when 0 < i && i < n - 1 -> String.sub name i (n - i)
  | Some _ | None -> ""

let under path base = path = base || List.mem base (parents path)

let relative_parts path ~anchor =
  if not (under path anchor) then None
  else
    let _, a = parts_of anchor and _, p = parts_of path in
    let rec strip a p =
      match (a, p) with [], rest -> rest | _ :: a, _ :: p -> strip a p | _ :: _, [] -> []
    in
    Some (strip a p)

(* os.path.realpath(filename, strict=False) of Python 3.14, step for step,
   except after a symbolic link loop, where it stops as Python 3.12 does. *)
exception Strict_failure
exception Unresolved_rest of string

(* Python 3.12's _joinrealpath on a loop returns os.path.join(newpath, rest)
   at each level of links being followed, innermost first, the rest of each
   level as rest.partition(sep) left it; realpath then applies abspath. *)
let unresolved_rest rest newpath =
  let rec levels current acc =
    match Stack.pop_opt rest with
    | None -> List.rev (List.rev current :: acc)
    | Some (Some part) -> levels (part :: current) acc
    | Some None ->
        (* below the marker: the path of the link being followed *)
        ignore (Stack.pop_opt rest);
        levels [] (List.rev current :: acc)
  in
  normpath (List.fold_left (fun path level -> join_text path (String.concat "/" level)) newpath (levels [] []))

let realpath_text ?(strict = false) ~cwd filename =
  let rest = Stack.create () in
  let push_parts text =
    List.iter (fun part -> Stack.push (Some part) rest) (List.rev (String.split_on_char '/' text))
  in
  push_parts filename;
  let part_count = ref (List.length (String.split_on_char '/' filename)) in
  let path = ref (if is_absolute filename then "/" else cwd) in
  let seen : (string, string option) Hashtbl.t = Hashtbl.create 8 in
  while !part_count > 0 do
    match Stack.pop rest with
    | None -> (
        (* a resolved link: the next entry is the link's own path *)
        match Stack.pop rest with
        | Some link -> Hashtbl.replace seen link (Some !path)
        | None -> ())
    | Some name -> (
        decr part_count;
        if name = "" || name = "." then ()
        else if name = ".." then
          path :=
            (match String.rindex_opt !path '/' with
            | Some 0 | None -> "/"
            | Some i -> String.sub !path 0 i)
        else
          let newpath = if !path = "/" then "/" ^ name else !path ^ "/" ^ name in
          match Unix.lstat newpath with
          | exception Unix.Unix_error _ -> if strict then raise Strict_failure else path := newpath
          | { Unix.st_kind = Unix.S_LNK; _ } -> (
              match Hashtbl.find_opt seen newpath with
              | Some (Some target) -> path := target
              | Some None ->
                  if strict then raise Strict_failure;
                  raise (Unresolved_rest (unresolved_rest rest newpath))
              | None -> (
                  match Unix.readlink newpath with
                  | exception Unix.Unix_error _ -> if strict then raise Strict_failure else path := newpath
                  | target ->
                      if is_absolute target then path := "/";
                      Hashtbl.replace seen newpath None;
                      Stack.push (Some newpath) rest;
                      Stack.push None rest;
                      push_parts target;
                      part_count := !part_count + List.length (String.split_on_char '/' target)))
          | _ -> path := newpath)
  done;
  !path

let realpath_text ?strict ~cwd filename =
  try realpath_text ?strict ~cwd filename with Unresolved_rest path -> path

(* Stack.pop on the marker pair: the marker [None] is followed (below it) by
   the link path pushed just before it, as Python's list does. *)

exception Symlink_loop of string

let realpath ~cwd p =
  let path = pathlib (realpath_text ~cwd p) in
  (* Python 3.12's Path.resolve: a stat of the result that fails with ELOOP
     raises RuntimeError; any other failure is ignored *)
  match Unix.stat path with
  | exception Unix.Unix_error (Unix.ELOOP, _, _) -> raise (Symlink_loop path)
  | _ | (exception Unix.Unix_error _) -> path

let realpath_unchecked ~cwd p = pathlib (realpath_text ~cwd p)

let realpath_strict ~cwd p =
  match realpath_text ~strict:true ~cwd p with
  | path -> Some (pathlib path)
  | exception Strict_failure -> None

let resolve p = realpath ~cwd:"/" p
let join a b = pathlib (join_text a b)

let child p name =
  if p = "/" then "/" ^ name else if p = "//" then "//" ^ name else p ^ "/" ^ name

let expanduser ~home path =
  if String.length path = 0 || path.[0] <> '~' then path
  else
    let i = match String.index_from_opt path 1 '/' with Some i -> i | None -> String.length path in
    let userhome =
      if i = 1 then
        match home with
        | Some h -> Some h
        | None -> ( try Some (Unix.getpwuid (Unix.getuid ())).Unix.pw_dir with Not_found -> None)
      else
        try Some (Unix.getpwnam (String.sub path 1 (i - 1))).Unix.pw_dir
        with Not_found | Unix.Unix_error _ -> None
    in
    match userhome with
    | None -> path
    | Some userhome ->
        let n = ref (String.length userhome) in
        while !n > 0 && userhome.[!n - 1] = '/' do decr n done;
        let joined = String.sub userhome 0 !n ^ String.sub path i (String.length path - i) in
        if joined = "" then "/" else joined

let fold_utf8 s ~valid ~invalid =
  let n = String.length s in
  let rec go i =
    if i < n then
      let d = String.get_utf_8_uchar s i in
      let len = Uchar.utf_decode_length d in
      if Uchar.utf_decode_is_valid d then valid (Uchar.utf_decode_uchar d) (String.sub s i len)
      else invalid (String.sub s i len);
      go (i + len)
  in
  go 0

(* Python's str.lower: full case mapping, and U+03A3 (capital sigma) in the
   Final_Sigma context, \p{cased} \p{case-ignorable}* _ !(\p{case-ignorable}*
   \p{cased}), maps to U+03C2 (handle_capital_sigma in unicodeobject.c). An
   invalid byte (a lone surrogate in Python) is neither cased nor
   case-ignorable. *)
let lower s =
  let units = ref [] in
  fold_utf8 s ~valid:(fun u raw -> units := `Valid (u, raw) :: !units) ~invalid:(fun raw -> units := `Invalid raw :: !units);
  let units = Array.of_list (List.rev !units) in
  let n = Array.length units in
  let cased = function `Valid (u, _) -> Uucp.Case.is_cased u | `Invalid _ -> false in
  let ignorable = function `Valid (u, _) -> Uucp.Case.is_case_ignorable u | `Invalid _ -> false in
  let rec first_not_ignorable i step =
    if i < 0 || i >= n then None else if ignorable units.(i) then first_not_ignorable (i + step) step else Some units.(i)
  in
  let final_sigma i =
    (match first_not_ignorable (i - 1) (-1) with Some u -> cased u | None -> false)
    && match first_not_ignorable (i + 1) 1 with Some u -> not (cased u) | None -> true
  in
  let b = Buffer.create (String.length s) in
  Array.iteri
    (fun i unit ->
      match unit with
      | `Invalid raw -> Buffer.add_string b raw
      | `Valid (u, _) when Uchar.to_int u = 0x3a3 ->
          Buffer.add_utf_8_uchar b (Uchar.of_int (if final_sigma i then 0x3c2 else 0x3c3))
      | `Valid (u, raw) -> (
          match Uucp.Case.Map.to_lower u with
          | `Self -> Buffer.add_string b raw
          | `Uchars us -> List.iter (Buffer.add_utf_8_uchar b) us))
    units;
  Buffer.contents b

let code_points s =
  let count = ref 0 in
  fold_utf8 s ~valid:(fun _ _ -> incr count) ~invalid:(fun raw -> count := !count + String.length raw);
  !count

let is_utf8 = String.is_valid_utf_8
