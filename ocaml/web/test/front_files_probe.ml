(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The Unicode tables of the front's file routes, for
   tests/web-front-files-differential.test.ts, which compares them with
   Python 3.12 over every code point:
   - [word]: the ranges of Py_unicode.is_word, one "first last" line each
     (decimal), surrogates excluded;
   - [netloc]: the code points Py_unicode.nfkc_has_netloc_delimiter holds;
   - [sanitize]: each line of standard input (UTF-8, the escape "\n" kept
     out) through Upload_store.sanitize. *)

let scalar cp = cp < 0xD800 || (cp > 0xDFFF && cp <= 0x10FFFF)

let word () =
  let start = ref None in
  let close last =
    match !start with
    | Some s ->
        Printf.printf "%d %d\n" s last;
        start := None
    | None -> ()
  in
  for cp = 0 to 0x10FFFF do
    if scalar cp && Py_unicode.is_word (Uchar.of_int cp) then (
      if !start = None then start := Some cp)
    else close (cp - 1)
  done;
  close 0x10FFFF

let netloc () =
  for cp = 0 to 0x10FFFF do
    if scalar cp && Py_unicode.nfkc_has_netloc_delimiter (Uchar.of_int cp) then
      Printf.printf "%d\n" cp
  done

let sanitize () =
  try
    while true do
      print_endline
        (Upload_store.name_text (Upload_store.sanitize (input_line stdin)))
    done
  with End_of_file -> ()

let () =
  match Sys.argv with
  | [| _; "word" |] -> word ()
  | [| _; "netloc" |] -> netloc ()
  | [| _; "sanitize" |] -> sanitize ()
  | _ ->
      prerr_endline "usage: front_files_probe word|netloc|sanitize";
      exit 2
