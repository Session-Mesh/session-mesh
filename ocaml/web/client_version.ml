(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* server.py's CLIENT_FILES, in its order *)
let client_files_fixed =
  [
    "index.html";
    "i18n.js";
    "folder-state.js";
    "history-state.js";
    "session-activity.js";
    "demo-catalog.js";
    "pane-actions.js";
    "workspace-spec.js";
    "terminal-links.js";
    "session-ui-links.js";
    "shortcuts.js";
    "update-notice.js";
    "claude-config-notice.js";
    "sessions-progress.js";
    "projects.js";
    "project-catalog.js";
    "work-view.js";
    "flow-view.js";
    "flow.css";
    "app.js";
    "local-entry.js";
    "style.css";
    "backend-account-panel.css";
    "themes.js";
    "themes.css";
    "sw.js";
    "board.html";
  ]

type version = string
type signature = (string * int * int) list
type t = { dir : string; mutable cache : signature * version }

let create root = { dir = Static_policy.root_path root; cache = ([], "") }

(* (STATIC / "i18n").glob("*.json"): every entry whose name ends with .json,
   whatever its kind; nothing when the directory cannot be listed. Sorted by
   code point, which is the byte order of UTF-8. *)
let catalogs t =
  match Sys.readdir (Filename.concat t.dir "i18n") with
  | exception Sys_error _ -> []
  | names ->
      Array.to_list names
      |> List.filter (String.ends_with ~suffix:".json")
      |> List.map (fun n -> "i18n/" ^ n)
      |> List.sort String.compare

let client_files t = client_files_fixed @ catalogs t
let read_bytes path = In_channel.with_open_bin path In_channel.input_all

let current t =
  let names = client_files t in
  let stats =
    List.map
      (fun name ->
        let st = File_stat.stat (Filename.concat t.dir name) in
        (name, File_stat.mtime_ns st, st.size))
      names
  in
  let cached, version = t.cache in
  (* the empty initial signature never equals one of the 25 fixed files *)
  if cached = stats then version
  else
    let digest =
      Digestif.SHA256.digestv_string
        (List.concat_map
           (fun name ->
             [ name; "\000"; read_bytes (Filename.concat t.dir name); "\000" ])
           names)
    in
    let version = String.sub (Digestif.SHA256.to_hex digest) 0 12 in
    t.cache <- (stats, version);
    version
