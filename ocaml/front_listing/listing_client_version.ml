(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let client_files =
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

type t = {
  static : string;
  mutable cache : ((string * float * int) list * string) option;
  lock : Mutex.t;
}

let create ~static = { static; cache = None; lock = Mutex.create () }

(* client_files(): CLIENT_FILES plus every i18n/*.json, sorted by name *)
let names t =
  let catalogs =
    match Sys.readdir (Filename.concat t.static "i18n") with
    | entries ->
        Array.to_list entries
        |> List.filter (fun n ->
            Filename.check_suffix n ".json" && n.[0] <> '.')
        |> List.sort String.compare
        |> List.map (fun n -> "i18n/" ^ n)
    | exception Sys_error _ -> []
  in
  client_files @ catalogs

let get t =
  Mutex.protect t.lock (fun () ->
      let names = names t in
      let stats =
        List.map
          (fun n ->
            let s = Unix.stat (Filename.concat t.static n) in
            (n, s.Unix.st_mtime, s.Unix.st_size))
          names
      in
      match t.cache with
      | Some (cached, version) when cached = stats -> version
      | Some _ | None ->
          let ctx =
            List.fold_left
              (fun ctx n ->
                let bytes =
                  In_channel.with_open_bin
                    (Filename.concat t.static n)
                    In_channel.input_all
                in
                Digestif.SHA256.feed_string ctx (n ^ "\000" ^ bytes ^ "\000"))
              Digestif.SHA256.empty names
          in
          let version =
            String.sub (Digestif.SHA256.to_hex (Digestif.SHA256.get ctx)) 0 12
          in
          t.cache <- Some (stats, version);
          version)
