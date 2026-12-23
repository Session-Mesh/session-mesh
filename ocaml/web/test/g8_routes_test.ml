(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The client version and the interface page on a static directory written
   here. The expected hashes were computed by server.py's client_version() on
   the same files (STATIC pointed at a copy of this fixture). *)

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

let write dir name text =
  let path = Filename.concat dir name in
  let parent = Filename.dirname path in
  if not (Sys.file_exists parent) then Sys.mkdir parent 0o700;
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

let root dir =
  match Static_policy.root dir with Ok r -> r | Error e -> Alcotest.fail e

let fixture () =
  let dir = Filename.temp_dir "g8-client-" "" in
  List.iter (fun n -> write dir n ("file " ^ n)) client_files;
  dir

let version t = (Client_version.current t :> string)

let hash () =
  let dir = fixture () in
  let t = Client_version.create (root dir) in
  Alcotest.(check string) "server.py's hash" "d68c7f947afe" (version t);
  Alcotest.(check string)
    "the same while nothing changes" "d68c7f947afe" (version t);
  write dir "i18n/en.json" {|{"a":1}|};
  write dir "i18n/fr.json" {|{"a":2}|};
  (* pathlib's glob lists a name that starts with a dot *)
  write dir "i18n/.x.json" "{}";
  write dir "i18n/notes.txt" "not a catalog";
  Alcotest.(check (list string))
    "the catalogs, sorted, after CLIENT_FILES"
    [ "i18n/.x.json"; "i18n/en.json"; "i18n/fr.json" ]
    (List.filteri
       (fun i _ -> i >= List.length client_files)
       (Client_version.client_files t));
  Alcotest.(check string) "with the catalogs" "bcf2dac876db" (version t)

let changes () =
  let dir = fixture () in
  let t = Client_version.create (root dir) in
  let before = version t in
  List.iter
    (fun name ->
      let v = version t in
      Out_channel.with_open_gen [ Open_append; Open_binary ]
        0o600 (Filename.concat dir name) (fun oc ->
          output_string oc "\n/* deployed */\n");
      Alcotest.(check bool) (name ^ " changes the version") true (version t <> v))
    client_files;
  Alcotest.(check bool) "differs from the first" true (version t <> before)

let raises () =
  let dir = fixture () in
  let t = Client_version.create (root dir) in
  Unix.mkdir (Filename.concat dir "i18n") 0o700;
  Unix.mkdir (Filename.concat dir "i18n/odd.json") 0o700;
  (match Client_version.current t with
  | _ -> Alcotest.fail "a directory named *.json was hashed"
  | exception (Sys_error _ | Unix.Unix_error _) -> ());
  Unix.rmdir (Filename.concat dir "i18n/odd.json");
  Unix.symlink "nowhere" (Filename.concat dir "i18n/gone.json");
  (match Client_version.current t with
  | _ -> Alcotest.fail "a dangling catalog was hashed"
  | exception (Sys_error _ | Unix.Unix_error _) -> ());
  Sys.remove (Filename.concat dir "i18n/gone.json");
  Sys.remove (Filename.concat dir "app.js");
  match Client_version.current t with
  | _ -> Alcotest.fail "a missing client file was hashed"
  | exception (Sys_error _ | Unix.Unix_error _) -> ()

let page () =
  let dir = fixture () in
  write dir "index.html"
    "<meta content=\"__CLIENT_VERSION__\">\r\n\
     <script src=\"/static/app.js\"></script>\r<script \
     src=\"/static/app.js\"></script>\n\
     <link href=\"/static/themes.css\"><link href=\"/static/style.css.map\">\n\
     <p>__CLIENT_VERSION__ é</p>\n";
  Unix.utimes (Filename.concat dir "app.js") 1_700_000_000.75 1_700_000_000.75;
  Unix.utimes (Filename.concat dir "themes.css") 1_600_000_000. 1_600_000_000.;
  Unix.utimes (Filename.concat dir "style.css") 1_500_000_000. 1_500_000_000.;
  let t = Client_version.create (root dir) in
  let v = version t in
  Alcotest.(check string)
    "stamped, every occurrence, newlines read as read_text reads them"
    (Printf.sprintf
       "<meta content=\"%s\">\n\
        <script src=\"/static/app.js?v=1700000000\"></script>\n\
        <script src=\"/static/app.js?v=1700000000\"></script>\n\
        <link href=\"/static/themes.css?v=1600000000\"><link \
        href=\"/static/style.css?v=1500000000.map\">\n\
        <p>%s é</p>\n"
       v v)
    (G8_routes.index_html (root dir) t)

let not_utf8 () =
  let dir = fixture () in
  write dir "index.html" "<p>\xff</p>";
  match G8_routes.index_html (root dir) (Client_version.create (root dir)) with
  | _ -> Alcotest.fail "a page that is not UTF-8 was served"
  | exception Sys_error _ -> ()

let () =
  Alcotest.run "g8_routes"
    [
      ( "client version",
        [
          Alcotest.test_case "server.py's hash" `Quick hash;
          Alcotest.test_case "each file changes it" `Quick changes;
          Alcotest.test_case "unreadable files raise" `Quick raises;
        ] );
      ( "page",
        [
          Alcotest.test_case "stamping" `Quick page;
          Alcotest.test_case "not UTF-8" `Quick not_utf8;
        ] );
    ]
