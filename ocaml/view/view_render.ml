(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type served_type = string

let inert_types =
  [ (".pdf", "application/pdf"); (".png", "image/png"); (".jpg", "image/jpeg"); (".jpeg", "image/jpeg");
    (".gif", "image/gif"); (".webp", "image/webp") ]

let inert_set = List.sort_uniq compare (List.map snd inert_types)

let content_type name =
  let ext = View_path.lower (View_path.suffix name) in
  match List.assoc_opt ext inert_types with
  | Some t -> t
  | None -> (
      match List.assoc_opt ext View_mime_table.types with
      | Some t -> t
      | None -> "application/octet-stream")

let plain_text = "text/plain; charset=utf-8"

let is_inert served =
  let main = match String.index_opt served ';' with Some i -> String.sub served 0 i | None -> served in
  List.mem (String.lowercase_ascii (String.trim main)) inert_set

let sandbox_doc = "allow-scripts allow-downloads"
let frame_sandbox served = if is_inert served then None else Some sandbox_doc

let no_data_out =
  "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' \
   data:; connect-src 'none'; form-action 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'"

let csp_active =
  Printf.sprintf
    "sandbox %s; %s; script-src 'self' 'unsafe-inline'; media-src 'self' data: blob:; frame-src 'self'; \
     manifest-src 'none'"
    sandbox_doc no_data_out

let csp_static =
  Printf.sprintf
    "sandbox; %s; script-src 'none'; media-src 'self' data: blob:; frame-src 'none'; manifest-src 'none'"
    no_data_out

let markdown_csp nonce =
  Printf.sprintf "sandbox %s; %s; script-src 'nonce-%s'; frame-src 'none'" sandbox_doc no_data_out
    (View_code.Nonce.to_string nonce)

let view_headers =
  [ ("X-Content-Type-Options", "nosniff"); ("Cache-Control", "no-cache"); ("Referrer-Policy", "no-referrer");
    ("Vary", "Sec-Fetch-Dest") ]

type request = {
  static : bool;
  source : bool;
  raw : bool;
  sec_fetch_dest : string option;
  is_get : bool;
  has_range : bool;
}

type body = { size : int; head : string Lazy.t; prefix : string Lazy.t }

type plan =
  | Too_large
  | Stream of { served : served_type; csp : string option }
  | Markdown_page
  | Diff_page of string
  | Code_page of string
  | Framed_html of served_type

let static_max_bytes = 8 * 1024 * 1024
let md_max_bytes = 4 * 1024 * 1024
let diff_max_bytes = 4 * 1024 * 1024
let md_ext = [ ".md"; ".markdown" ]
let diff_ext = [ ".diff"; ".patch" ]
let static_ext = [ ".html"; ".htm"; ".svg" ]

let source_lang =
  [ (".md", "markdown"); (".markdown", "markdown"); (".html", "html"); (".htm", "html"); (".svg", "xml");
    (".diff", "plaintext"); (".patch", "plaintext") ]

let is_navigation dest =
  List.mem (Option.value dest ~default:"document") [ "document"; "iframe"; "frame" ]

let is_frame_navigation r =
  r.is_get && (not r.has_range) && match r.sec_fetch_dest with Some ("iframe" | "frame") -> true | _ -> false

let plain = Stream { served = plain_text; csp = Some csp_active }

let code_response r body language =
  let head = Lazy.force body.head in
  if r.raw || body.size > View_code.max_bytes || not (View_code.is_text head) then plain
  else Code_page language

let plan r ~name body =
  let ext = View_path.lower (View_path.suffix name) in
  if r.static && List.mem ext static_ext then
    if body.size > static_max_bytes then Too_large
    else Stream { served = content_type name; csp = Some csp_static }
  else
    match List.assoc_opt ext source_lang with
    | Some language when r.source && is_navigation r.sec_fetch_dest -> code_response r body language
    | _ ->
        if List.mem ext md_ext && (not r.raw) && body.size <= md_max_bytes then Markdown_page
        else if List.mem ext md_ext then plain
        else if List.mem ext diff_ext && (not r.raw) && is_navigation r.sec_fetch_dest then
          if body.size > diff_max_bytes then plain
          else
            let data = Lazy.force body.prefix in
            if String.length data > diff_max_bytes || String.contains data '\000' then plain
            else Diff_page data
        else
          match View_code.language_for name with
          | Some language when is_navigation r.sec_fetch_dest -> code_response r body language
          | _ ->
              let served = content_type name in
              if (ext = ".html" || ext = ".htm") && is_frame_navigation r then Framed_html served
              else if is_inert served then Stream { served; csp = None }
              else Stream { served; csp = Some csp_active }

let page ~template ~name ~text nonce =
  View_code.fill template
    [
      ("title", View_code.html_escape name);
      ("src", View_code.script_json ~ensure_ascii:true (View_code.decode_replace text));
      ("nonce", View_code.Nonce.to_string nonce);
    ]

let markdown_page = page
let diff_page = page

(* ------------------------------------------------------------- history bridge *)

let frame_space c = c = ' ' || c = '\t' || c = '\r' || c = '\n' || c = '\x0c'
let frame_tag_boundary c = frame_space c || c = '>' || c = '/'

let starts_at s pos prefix =
  let n = String.length prefix in
  pos >= 0 && pos + n <= String.length s && String.sub s pos n = prefix

let find_from s pos sub =
  let n = String.length sub and m = String.length s in
  let rec go i = if i + n > m then -1 else if String.sub s i n = sub then i else go (i + 1) in
  go pos

let frame_prefix_end first start =
  let rec go position =
    let position = ref position in
    while !position < String.length first && frame_space first.[!position] do incr position done;
    if not (starts_at first !position "<!--") then !position
    else
      let comment_end = find_from first (!position + 4) "-->" in
      if comment_end < 0 then start else go (comment_end + 3)
  in
  go start

let frame_named_tag_end first start name =
  let name_end = start + 1 + String.length name in
  let lower_slice =
    if start + 1 > String.length first then ""
    else
      String.lowercase_ascii
        (String.sub first (start + 1) (min name_end (String.length first) - (start + 1)))
  in
  if not (starts_at first start "<") || lower_slice <> name then None
  else if name_end = String.length first || not (frame_tag_boundary first.[name_end]) then None
  else
    let rec scan position quote =
      if position >= String.length first then None
      else
        let c = first.[position] in
        match quote with
        | Some q -> scan (position + 1) (if c = q then None else quote)
        | None ->
            if c = '"' || c = '\'' then scan (position + 1) (Some c)
            else if c = '>' then Some (position + 1)
            else if c = '<' then None
            else scan (position + 1) None
    in
    scan name_end None

let multibyte_boms = [ "\xff\xfe\x00\x00"; "\x00\x00\xfe\xff"; "\xff\xfe"; "\xfe\xff" ]

let history_bridge_offset first =
  if List.exists (fun bom -> starts_at first 0 bom) multibyte_boms then None
  else
    let start = if starts_at first 0 "\xef\xbb\xbf" then 3 else 0 in
    let doctype_start = frame_prefix_end first start in
    let start =
      match frame_named_tag_end first doctype_start "!doctype" with Some d -> d | None -> start
    in
    let prologue = frame_prefix_end first start in
    match frame_named_tag_end first prologue "html" with
    | Some html -> (
        let head_start = frame_prefix_end first html in
        match frame_named_tag_end first head_start "head" with Some head -> Some head | None -> Some html)
    | None -> (
        match frame_named_tag_end first prologue "head" with Some head -> Some head | None -> Some start)

(* ------------------------------------------------------------- viewlib *)

type viewlib = Own of string | Vendored of string

let viewlib_vendored =
  [ "marked.min.js"; "mermaid.min.js"; "highlight.min.js"; "purify.min.js"; "hljs-github-dark.min.css";
    "hljs-github.min.css" ]

let viewlib name =
  if List.mem name [ "diff-view.js"; "session-ui-links.js" ] then Some (Own name)
  else if List.mem name viewlib_vendored then Some (Vendored name)
  else None
