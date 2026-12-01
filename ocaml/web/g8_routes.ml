(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* index()'s stamped assets, in its order *)
let stamped =
  [
    "folder-state.js";
    "history-state.js";
    "session-activity.js";
    "demo-catalog.js";
    "pane-actions.js";
    "workspace-spec.js";
    "terminal-links.js";
    "shortcuts.js";
    "app.js";
    "local-entry.js";
    "style.css";
    "flow.css";
    "backend-account-panel.css";
    "themes.js";
    "themes.css";
  ]

(* str.replace(old, new): every occurrence, left to right, without overlap *)
let replace_all text ~sub ~by =
  let n = String.length text and m = String.length sub in
  let b = Buffer.create (n + 64) in
  let rec go from i =
    if i + m > n then Buffer.add_substring b text from (n - from)
    else if String.sub text i m = sub then (
      Buffer.add_substring b text from (i - from);
      Buffer.add_string b by;
      go (i + m) (i + m))
    else go from (i + 1)
  in
  if m = 0 then text
  else (
    go 0 0;
    Buffer.contents b)

(* read_text(): UTF-8 (a decoding error raises), "\r\n" and "\r" read as
   "\n" *)
let read_text path =
  let raw = In_channel.with_open_bin path In_channel.input_all in
  if not (String.is_valid_utf_8 raw) then
    raise (Sys_error (path ^ ": not UTF-8"));
  let b = Buffer.create (String.length raw) in
  let n = String.length raw in
  let rec go i =
    if i < n then
      match raw.[i] with
      | '\r' ->
          Buffer.add_char b '\n';
          go (if i + 1 < n && raw.[i + 1] = '\n' then i + 2 else i + 1)
      | c ->
          Buffer.add_char b c;
          go (i + 1)
  in
  go 0;
  Buffer.contents b

(* int(st.st_mtime): the float os.stat computes (sec + nsec * 1e-9), cut
   toward zero *)
let int_mtime (st : File_stat.t) =
  truncate (Float.of_int st.mtime_sec +. (Float.of_int st.mtime_nsec *. 1e-9))

let index_html root version =
  let dir = Static_policy.root_path root in
  let file name = Filename.concat dir name in
  let html =
    replace_all
      (read_text (file "index.html"))
      ~sub:"__CLIENT_VERSION__"
      ~by:(Client_version.current version :> string)
  in
  List.fold_left
    (fun html name ->
      let v = int_mtime (File_stat.stat (file name)) in
      replace_all html ~sub:("/static/" ^ name)
        ~by:(Printf.sprintf "/static/%s?v=%d" name v))
    html stamped

let index root version (_ : Auth.owner Auth.request) (_ : Route_handler.context)
    =
  let html = index_html root version in
  Ws_http.respond
    ~headers:
      (Http.Header.of_list
         [
           ("Content-Type", "text/html; charset=utf-8");
           ("Cache-Control", "no-store");
           ("Content-Security-Policy", Static_policy.index_csp);
         ])
    ~status:`OK html

let file_route ~fs root ?content_type ?cache_control name
    (_ : Auth.unauthenticated Auth.request) (context : Route_handler.context) =
  Static_files.serve_file ~fs ?content_type ?cache_control context.request
    (Filename.concat (Static_policy.root_path root) name)

let routes ~fs root =
  let version = Client_version.create (Static_policy.root_path root) in
  Route_handler.
    [
      Native (Route_registry.get_root, index root version);
      Native
        ( Route_registry.get_sw_js,
          file_route ~fs root ~content_type:"text/javascript; charset=utf-8"
            ~cache_control:"no-cache" "sw.js" );
      Native
        ( Route_registry.get_manifest_webmanifest,
          file_route ~fs root ~content_type:"application/manifest+json"
            ~cache_control:"no-cache" "manifest.webmanifest" );
      Native (Route_registry.get_favicon_svg, file_route ~fs root "favicon.svg");
    ]
