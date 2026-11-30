(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The shared vectors: text macros, placeholders and the comparison. *)

type json = Yojson.Safe.t

let load name =
  let ic = open_in_bin (Filename.concat "vectors" name) in
  let text = really_input_string ic (in_channel_length ic) in
  close_in ic;
  Yojson.Safe.from_string text

let member key (v : json) = match v with `Assoc l -> Option.value (List.assoc_opt key l) ~default:`Null | _ -> `Null
let section name (v : json) = match member name v with `List l -> l | _ -> failwith ("no section " ^ name)
let string_of = function `String s -> s | _ -> failwith "string expected"

(* [@@pad(n,text)@@] is [text] repeated [n] times, and [@@at@@] is an at sign. *)
let replace_all_at s =
  let ls = 6 in
  let b = Buffer.create (String.length s) in
  let i = ref 0 in
  while !i < String.length s do
    if !i + ls <= String.length s && String.sub s !i ls = "@@at@@" then (Buffer.add_char b '@'; i := !i + ls)
    else (Buffer.add_char b s.[!i]; incr i)
  done;
  Buffer.contents b

let expand text =
  let b = Buffer.create (String.length text) in
  let n = String.length text in
  let rec go i =
    if i >= n then ()
    else if i + 6 < n && String.sub text i 6 = "@@pad(" then begin
      let comma = String.index_from text i ',' in
      let count = int_of_string (String.sub text (i + 6) (comma - i - 6)) in
      let close =
        let rec find j = if String.sub text j 3 = ")@@" then j else find (j + 1) in
        find comma
      in
      let unit = String.sub text (comma + 1) (close - comma - 1) in
      for _ = 1 to count do Buffer.add_string b unit done;
      go (close + 3)
    end
    else begin
      Buffer.add_char b text.[i];
      go (i + 1)
    end
  in
  go 0;
  replace_all_at (Buffer.contents b)

let replace_all ~sub ~by s =
  let ls = String.length sub in
  let b = Buffer.create (String.length s) in
  let i = ref 0 in
  while !i < String.length s do
    if !i + ls <= String.length s && String.sub s !i ls = sub then begin
      Buffer.add_string b by;
      i := !i + ls
    end
    else begin
      Buffer.add_char b s.[!i];
      incr i
    end
  done;
  Buffer.contents b

let tmp_root () =
  let dir = Filename.temp_dir "project-reads-" "" in
  Unix.realpath dir

let rec remove_tree path =
  match Unix.lstat path with
  | { Unix.st_kind = S_DIR; _ } ->
      Array.iter (fun f -> remove_tree (Filename.concat path f)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error _ -> ()

let rec mkdir_p path =
  if not (Sys.file_exists path) then begin
    mkdir_p (Filename.dirname path);
    Unix.mkdir path 0o755
  end

let write_file path text =
  mkdir_p (Filename.dirname path);
  let oc = open_out_bin path in
  output_string oc text;
  close_out oc

(* The directory layout of a vector. *)
let apply_fs root entries =
  List.iter
    (fun e ->
      let path = Filename.concat root (string_of (member "path" e)) in
      match string_of (member "kind" e) with
      | "dir" -> mkdir_p path
      | "file" ->
          write_file path (match member "text" e with `String t -> t | _ -> "");
          (match member "mode" e with `String m -> Unix.chmod path (int_of_string ("0o" ^ m)) | _ -> ())
      | "symlink" ->
          mkdir_p (Filename.dirname path);
          Unix.symlink (replace_all ~sub:"$ROOT" ~by:root (string_of (member "target" e))) path
      | other -> failwith other)
    entries

(* Long strings are compared by their length and digest. *)
let rec long_strings (v : json) : json =
  match v with
  | `String s when Mesh_project_reads.Pyjson.code_points s > 300 ->
      `String (Printf.sprintf "$long:%d:%s" (Mesh_project_reads.Pyjson.code_points s) (String.sub (Digestif.SHA256.(to_hex (digest_string s))) 0 12))
  | `List l -> `List (List.map long_strings l)
  | `Assoc l -> `Assoc (List.map (fun (k, x) -> (k, long_strings x)) l)
  | other -> other

let rec strict_equal (a : json) (b : json) =
  match (a, b) with
  | `Assoc x, `Assoc y ->
      List.length x = List.length y
      && List.for_all (fun (k, v) -> match List.assoc_opt k y with Some w -> strict_equal v w | None -> false) x
  | `List x, `List y -> List.length x = List.length y && List.for_all2 strict_equal x y
  | `Float x, `Float y -> x = y
  | `Float x, `Int y | `Int y, `Float x -> x = float_of_int y (* JavaScript wrote the expected value *)
  | x, y -> x = y

let json_testable =
  Alcotest.testable (fun fmt v -> Format.pp_print_string fmt (Yojson.Safe.pretty_to_string v)) strict_equal

(* One alcotest case per vector. *)
let cases name section_name f =
  let document = load name in
  List.mapi
    (fun i c ->
      let title = match member "name" c with `String s -> s | _ -> Printf.sprintf "%s %d" section_name i in
      Alcotest.test_case title `Quick (fun () -> f c))
    (section section_name document)
