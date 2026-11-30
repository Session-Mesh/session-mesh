(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let max_bytes = 4 * 1024 * 1024

let code_lang =
  [
    (".py", "python"); (".pyi", "python"); (".ml", "fsharp"); (".mli", "fsharp"); (".mll", "fsharp");
    (".mly", "fsharp"); (".js", "javascript"); (".mjs", "javascript"); (".cjs", "javascript");
    (".jsx", "javascript"); (".ts", "typescript"); (".tsx", "typescript"); (".json", "json");
    (".jsonc", "json"); (".jsonl", "plaintext"); (".yaml", "yaml"); (".yml", "yaml"); (".toml", "ini");
    (".ini", "ini"); (".cfg", "ini"); (".conf", "ini"); (".sh", "shell"); (".bash", "shell"); (".zsh", "shell");
    (".rs", "rust"); (".go", "go"); (".c", "c"); (".h", "c"); (".cc", "cpp"); (".cpp", "cpp"); (".hpp", "cpp");
    (".cxx", "cpp"); (".java", "java"); (".kt", "kotlin"); (".scala", "scala"); (".rb", "ruby");
    (".php", "php"); (".lua", "lua"); (".pl", "perl"); (".sql", "sql"); (".css", "css"); (".scss", "scss");
    (".less", "less"); (".swift", "swift"); (".dart", "dart"); (".r", "r"); (".jl", "julia");
    (".tex", "plaintext"); (".diff", "plaintext"); (".patch", "plaintext"); (".txt", "plaintext");
    (".log", "plaintext"); (".csv", "plaintext"); (".xml", "xml"); (".proto", "protobuf");
    (".graphql", "graphql"); (".el", "scheme"); (".clj", "clojure"); (".ex", "elixir"); (".exs", "elixir");
    (".erl", "plaintext"); (".hs", "plaintext"); (".v", "plaintext"); (".sv", "systemverilog");
    (".md", "markdown"); (".rst", "restructuredtext"); (".tf", "hcl"); (".hcl", "hcl");
    (".ps1", "powershell"); (".bat", "bat"); (".cs", "csharp"); (".m", "objective-c");
    (".qnt", "typescript"); (".tla", "plaintext"); (".sol", "solidity"); (".mligo", "cameligo");
    (".tz", "plaintext"); (".dockerfile", "dockerfile"); (".mk", "plaintext"); (".vue", "html");
    (".svelte", "html");
  ]

let code_names =
  [ ("Dockerfile", "dockerfile"); ("Makefile", "plaintext"); ("dune", "scheme"); ("dune-project", "scheme");
    ("CMakeLists.txt", "plaintext"); ("Justfile", "plaintext") ]

let language_for name =
  match List.assoc_opt name code_names with
  | Some lang -> Some lang
  | None -> List.assoc_opt (View_path.lower (View_path.suffix name)) code_lang

let is_text data =
  let n = min 8192 (String.length data) in
  not (String.contains (String.sub data 0 n) '\000')

module Nonce = struct
  type t = string

  let valid c = match c with 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true | _ -> false

  let of_string s =
    if String.length s >= 1 && String.length s <= 64 && String.for_all valid s then Some s else None

  let to_string s = s
  let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

  let generate () =
    let raw = In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic 16) in
    (* base64url of 16 bytes, unpadded: 22 characters *)
    let b = Buffer.create 22 in
    let bits = ref 0 and acc = ref 0 in
    String.iter
      (fun c ->
        acc := (!acc lsl 8) lor Char.code c;
        bits := !bits + 8;
        while !bits >= 6 do
          bits := !bits - 6;
          Buffer.add_char b alphabet.[(!acc lsr !bits) land 63]
        done)
      raw;
    if !bits > 0 then Buffer.add_char b alphabet.[(!acc lsl (6 - !bits)) land 63];
    Buffer.contents b
end

let code_csp nonce ~sandbox =
  Printf.sprintf
    "sandbox %s; default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; \
     font-src 'self' data:; connect-src 'none'; form-action 'none'; worker-src 'none'; object-src \
     'none'; base-uri 'none'; script-src 'nonce-%s'; frame-src 'none'"
    sandbox nonce

let html_escape text =
  let b = Buffer.create (String.length text) in
  String.iter
    (function
      | '&' -> Buffer.add_string b "&amp;"
      | '<' -> Buffer.add_string b "&lt;"
      | '>' -> Buffer.add_string b "&gt;"
      | '"' -> Buffer.add_string b "&quot;"
      | c -> Buffer.add_char b c)
    text;
  Buffer.contents b

let replace_all ~sub ~by s =
  let n = String.length sub in
  let b = Buffer.create (String.length s) in
  let rec go i =
    if i > String.length s - n then Buffer.add_string b (String.sub s i (String.length s - i))
    else if String.sub s i n = sub then (
      Buffer.add_string b by;
      go (i + n))
    else (
      Buffer.add_char b s.[i];
      go (i + 1))
  in
  go 0;
  Buffer.contents b

let script_json ~ensure_ascii text =
  let s =
    View_json.string_literal ~ensure_ascii text
    |> replace_all ~sub:"</" ~by:"<\\/"
    |> replace_all ~sub:"<!--" ~by:"<\\u0021--"
  in
  if ensure_ascii then s
  else s |> replace_all ~sub:"\xe2\x80\xa8" ~by:"\\u2028" |> replace_all ~sub:"\xe2\x80\xa9" ~by:"\\u2029"

let fill template values =
  let n = String.length template in
  let b = Buffer.create (n * 2) in
  let rec go i =
    if i >= n then ()
    else if i + 1 < n && template.[i] = '{' && template.[i + 1] = '{' then
      match String.index_from_opt template (i + 2) '}' with
      | Some j when j + 1 < n && template.[j + 1] = '}' -> (
          let name = String.sub template (i + 2) (j - i - 2) in
          match List.assoc_opt name values with
          | Some v ->
              Buffer.add_string b v;
              go (j + 2)
          | None ->
              Buffer.add_char b '{';
              go (i + 1))
      | _ ->
          Buffer.add_char b '{';
          go (i + 1)
    else (
      Buffer.add_char b template.[i];
      go (i + 1))
  in
  go 0;
  Buffer.contents b

let decode_replace s =
  if String.is_valid_utf_8 s then s
  else
    let b = Buffer.create (String.length s) in
    let n = String.length s in
    let rec go i =
      if i < n then (
        let d = String.get_utf_8_uchar s i in
        Buffer.add_utf_8_uchar b (Uchar.utf_decode_uchar d);
        go (i + Uchar.utf_decode_length d))
    in
    go 0;
    Buffer.contents b

let code_page ~template ~monaco_version ~name ~text nonce ~language =
  fill template
    [
      ("title", html_escape name); ("src", script_json ~ensure_ascii:false text); ("nonce", nonce);
      ("lang", language); ("monaco", monaco_version);
    ]

let monaco_version ~loader_js =
  let head = decode_replace loader_js in
  (* the first 2000 code points *)
  let rec cut i count =
    if i >= String.length head || count = 2000 then i
    else cut (i + Uchar.utf_decode_length (String.get_utf_8_uchar head i)) (count + 1)
  in
  let head = String.sub head 0 (cut 0 0) in
  let key = "Version: " in
  let k = String.length key in
  let is_first c = c >= '0' && c <= '9' in
  let is_rest c =
    match c with '0' .. '9' | 'A' .. 'Z' | 'a' .. 'z' | '.' | '-' -> true | _ -> false
  in
  let rec search i =
    if i + k >= String.length head then "unknown"
    else if String.sub head i k = key && is_first head.[i + k] then (
      let j = ref (i + k + 1) in
      while !j < String.length head && is_rest head.[!j] do incr j done;
      String.sub head (i + k) (!j - i - k))
    else search (i + 1)
  in
  search 0

let monaco_file ~monaco tail =
  if View_path.has_nul tail then Error `Not_found
  else
    let written = View_path.join (View_path.to_string monaco) tail in
    match View_path.realpath ~cwd:"/" written with
    | exception View_path.Symlink_loop _ -> Error `Server_error
    | path ->
        let parents = List.map View_path.to_string (View_path.parents path) in
        if
          List.mem (View_path.to_string monaco) parents
          && match Unix.stat (View_path.to_string path) with
             | { Unix.st_kind = Unix.S_REG; _ } -> true
             | _ -> false
             | exception Unix.Unix_error _ -> false
        then Ok path
        else Error `Not_found
