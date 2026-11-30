(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = View_path
module V = View_policy

let max_entries = 2000

type entry = { name : string; dir : bool; size : int option; link : bool }

type listing = {
  path : P.resolved P.t;
  parent : string option;
  entries : entry list;
  truncated : bool;
}

let ( let* ) = Result.bind
let cwd () = try Sys.getcwd () with Sys_error _ -> "/"

let resolve_dir t target ~bases =
  let path = P.pathlib (P.expanduser ~home:(Some (V.home t)) target) in
  let candidates =
    if P.is_absolute path then [ path ]
    else List.map (fun b -> P.join b path) (match bases with [] -> [ V.home t ] | b -> b)
  in
  let rec go = function
    | [] -> Error (V.Folder_not_found target)
    | candidate :: rest -> (
        if V.lexically_denied t candidate then Error V.Protected_folder
        else if P.has_nul candidate then go rest (* ValueError: skipped *)
        else
          match P.realpath ~cwd:(cwd ()) candidate with
          | exception P.Symlink_loop _ -> go rest (* RuntimeError: skipped *)
          | resolved ->
              if V.root_of t resolved = None then Error V.Outside_roots
              else
                let* protected = V.denied t resolved in
                if protected then Error V.Protected_folder
                else if V.is_dir (P.to_string resolved) then Ok resolved
                else go rest)
  in
  go candidates

(* the sort key [name.lower()] compared as Python compares str: by code
   point, an undecodable byte being the lone surrogate U+DC80 + byte *)
let sort_key name =
  let lowered = P.lower name in
  let b = Buffer.create (String.length lowered) in
  let n = String.length lowered in
  let rec go i =
    if i < n then (
      let d = String.get_utf_8_uchar lowered i in
      let len = Uchar.utf_decode_length d in
      if Uchar.utf_decode_is_valid d then Buffer.add_string b (String.sub lowered i len)
      else
        String.iter
          (fun c ->
            (* U+DC80 + byte in UTF-8's bit layout: ordered like the code point *)
            let cp = 0xdc00 + Char.code c in
            Buffer.add_char b (Char.chr (0xe0 lor (cp lsr 12)));
            Buffer.add_char b (Char.chr (0x80 lor ((cp lsr 6) land 0x3f)));
            Buffer.add_char b (Char.chr (0x80 lor (cp land 0x3f))))
          (String.sub lowered i len);
      go (i + len))
  in
  go 0;
  Buffer.contents b

let listing t target ~bases =
  let* directory = resolve_dir t target ~bases in
  let dir = P.to_string directory in
  let* protected = V.listed_entry_protected t in
  let scanned = ref 0 in
  let read () =
    let handle = Unix.opendir dir in
    Fun.protect
      ~finally:(fun () -> Unix.closedir handle)
      (fun () ->
        let rec loop acc count =
          if count >= max_entries then List.rev acc
          else
            match Unix.readdir handle with
            | exception End_of_file -> List.rev acc
            | "." | ".." -> loop acc count
            | name when protected (P.child directory name) ->
                (* counted as browse.py counts it, not shown *)
                incr scanned;
                loop acc (count + 1)
            | name ->
                incr scanned;
                let full = P.child directory name in
                let dir, size =
                  match Unix.stat full with
                  | { Unix.st_kind = Unix.S_DIR; _ } -> (true, Some 0)
                  | st -> (false, Some st.Unix.st_size)
                  | exception Unix.Unix_error _ -> (false, None)
                in
                let link =
                  match Unix.lstat full with
                  | { Unix.st_kind = Unix.S_LNK; _ } -> true
                  | _ -> false
                  | exception Unix.Unix_error _ -> false
                in
                loop ({ name; dir; size; link } :: acc) (count + 1)
        in
        loop [] 0)
  in
  match read () with
  | exception Unix.Unix_error ((Unix.EACCES | Unix.EPERM), _, _) -> Error V.Read_denied
  | exception Unix.Unix_error (e, _, _) -> Error (V.Server_error (Unix.error_message e))
  | entries ->
      let keyed = List.map (fun e -> ((not e.dir, sort_key e.name), e)) entries in
      let entries = List.map snd (List.stable_sort (fun (a, _) (b, _) -> compare a b) keyed) in
      let root = V.root_of t directory in
      let parent =
        match root with
        | Some r when P.to_string r = dir -> None
        | _ -> Some (P.to_string (P.parent directory))
      in
      Ok { path = directory; parent; entries; truncated = !scanned >= max_entries }

let request t body =
  match body with
  | `Assoc fields -> (
      let get = V.field fields in
      match V.clean_path_arg (get "path") with
      | None -> Error V.Path_expected
      | Some path ->
          let* bases = V.clean_bases t ~base:(get "base") ~bases:(get "bases") in
          listing t path ~bases)
  | _ -> Error V.Path_expected

let resolve_dir t target ~bases = V.guard (fun () -> resolve_dir t target ~bases)
let listing t target ~bases = V.guard (fun () -> listing t target ~bases)
let request t body = V.guard (fun () -> request t body)

let listing_json l =
  View_json.Object
    [
      ("path", View_json.String (P.to_string l.path));
      ("parent", match l.parent with Some p -> View_json.String p | None -> View_json.Null);
      ( "entries",
        View_json.List
          (List.map
             (fun e ->
               View_json.Object
                 [
                   ("name", View_json.String e.name); ("dir", View_json.Bool e.dir);
                   ("size", match e.size with Some s -> View_json.Int s | None -> View_json.Null);
                   ("link", View_json.Bool e.link);
                 ])
             l.entries) );
      ("truncated", View_json.Bool l.truncated);
    ]
