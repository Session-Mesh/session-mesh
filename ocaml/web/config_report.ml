(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Pyjson = Mesh_project_reads.Pyjson

type t = {
  getenv : string -> string option;
  install_dir : string;
  conf_dir : string;
  pty_socket : string;
  cache_dir : string;
  port : int;
  listen_host : string;
  trust_proxy : bool;
  client_version : Client_version.t;
  bin_dir : string;
  board : string;
}

let ( let* ) = Result.bind
let path = Launch_settings.pathlib
let join dir name = path (dir ^ "/" ^ name)

(* Path.parent of an absolute path *)
let parent p = Filename.dirname (path p)

let create ~getenv ~install_dir ~conf_dir ~pty_socket ~cache_dir ~port
    ~trust_proxy ~client_version =
  let message = Result.map_error Launch_install.error_message in
  let* bin_dir =
    message (Launch_install.runtime_bin ~env:getenv ~source_dir:install_dir)
  in
  let* board =
    message
      (Launch_install.mesh_executable ~env:getenv ~source_dir:install_dir
         "mesh-board-mcp")
  in
  Ok
    {
      getenv;
      install_dir;
      conf_dir;
      pty_socket;
      cache_dir;
      port;
      listen_host =
        (match getenv "MESH_HOST" with Some h -> h | None -> "127.0.0.1");
      trust_proxy;
      client_version;
      bin_dir;
      board;
    }

(* Path.exists of Python 3.12: false for the errors it ignores, raised for
   the others *)
let exists p =
  match Unix.stat p with
  | _ -> true
  | exception
      Unix.Unix_error
        ((Unix.ENOENT | Unix.ENOTDIR | Unix.EBADF | Unix.ELOOP), _, _) ->
      false

let is_file p =
  match Unix.stat p with
  | { Unix.st_kind = Unix.S_REG; _ } -> true
  | {
   Unix.st_kind =
     ( Unix.S_DIR | Unix.S_CHR | Unix.S_BLK | Unix.S_LNK | Unix.S_FIFO
     | Unix.S_SOCK );
   _;
  } ->
      false
  | exception Unix.Unix_error _ -> false

(* agentmcp._is_executable *)
let is_executable p =
  is_file p
  &&
  match Unix.access p [ Unix.X_OK ] with
  | () -> true
  | exception Unix.Unix_error _ -> false

let which t cmd = External_url.which ~path:(t.getenv "PATH") cmd
let opt_string = function Some s -> `String s | None -> `Null

let is_hex_revision s =
  let n = String.length s in
  n >= 7 && n <= 64
  && String.for_all (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false) s

let digits s =
  s <> "" && String.for_all (function '0' .. '9' -> true | _ -> false) s

(* _RELEASE_TAG.match: ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$, where $
   also matches before a final newline *)
let release_tag name =
  let name =
    if String.ends_with ~suffix:"\n" name then
      String.sub name 0 (String.length name - 1)
    else name
  in
  String.length name > 1
  && name.[0] = 'v'
  &&
  let body = String.sub name 1 (String.length name - 1) in
  let version, suffix =
    match String.index_opt body '-' with
    | Some i ->
        ( String.sub body 0 i,
          Some (String.sub body (i + 1) (String.length body - i - 1)) )
    | None -> (body, None)
  in
  (match String.split_on_char '.' version with
    | [ a; b; c ] -> digits a && digits b && digits c
    | _ -> false)
  &&
  match suffix with
  | None -> true
  | Some s ->
      s <> ""
      && String.for_all
           (function
             | '0' .. '9' | 'A' .. 'Z' | 'a' .. 'z' | '.' -> true | _ -> false)
           s

let basename p =
  let p = path p in
  if p = "/" then "" else Filename.basename p

let release_identity ~install_dir =
  let release_dir = parent install_dir in
  let raw =
    match
      In_channel.with_open_bin
        (join release_dir "bundle.json")
        In_channel.input_all
    with
    | exception Sys_error _ -> None
    | text -> (
        match Pyjson.decode ~max_bytes:(String.length text + 1) text with
        | Ok (`Assoc _ as raw) -> Some raw
        | Ok _ | Error _ -> None)
  in
  match raw with
  | Some (`Assoc fields) ->
      (* raw.get: the last of a duplicated key, as json.loads keeps it *)
      let revision =
        match List.assoc_opt "source_revision" (List.rev fields) with
        | Some (`String r) when is_hex_revision r ->
            `String (String.sub r 0 (min 12 (String.length r)))
        | Some _ | None -> `Null
      in
      let name = basename release_dir in
      `Assoc
        [
          ("release", if release_tag name then `String name else `Null);
          ("revision", revision);
        ]
  | Some _ | None ->
      `Assoc
        [
          ( "release",
            if exists (join install_dir ".git") then `String "development"
            else `Null );
          ("revision", `Null);
        ]

(* sorted({launchplan.agent_type(kind) for kind in launchplan.catalogue()}) *)
let agents t settings =
  let enabled = Client_configuration.enabled_agents settings in
  Client_registry.declarations Mesh_clients.registry
  |> List.sort (fun (module A : Client_intf.CLIENT) (module B : Client_intf.CLIENT) -> String.compare A.name B.name)
  |> List.map (fun (module C : Client_intf.CLIENT) ->
      let agent = C.name in
      `Assoc
        [
          ("agent", `String agent);
          ("path", opt_string (which t agent));
          ("version", `Null);
          ( "enabled",
            `Bool
              (List.exists (fun preset -> List.mem preset enabled) C.presets) );
        ])

let subscriptions t =
  match
    In_channel.with_open_bin (join t.conf_dir "push.json") In_channel.input_all
  with
  | exception Sys_error _ -> 0
  | text -> List.length (Mesh_webpush.Webpush.Subs.of_text text)

let claude_config_layout ~getenv =
  let value key = Option.value (getenv key) ~default:"" in
  let home = value "HOME" in
  if home = "" || Filename.is_relative home || String.contains home '\000' then `Null
  else
    let folder = Filename.concat home ".claude" in
    let configured = value "CLAUDE_CONFIG_DIR" in
    let same a b = a.Unix.st_dev = b.Unix.st_dev && a.st_ino = b.st_ino in
    try
      if configured <> ""
         && (Filename.is_relative configured
             || ((List.mem ".." (String.split_on_char '/' configured)
                  || List.mem ".." (String.split_on_char '/' folder)
                  || Mesh_pycompat.normpath configured <> Mesh_pycompat.normpath folder)
                 && not (same (Unix.stat configured) (Unix.stat folder)))) then `Null
      else
        let legacy = Unix.stat (Filename.concat home ".claude.json") in
        if legacy.st_kind <> Unix.S_REG then `Null
        else
          let target =
            try Some (Unix.stat (Filename.concat folder ".claude.json"))
            with Unix.Unix_error (Unix.ENOENT, _, _) -> None
          in
          match target with
          | Some target when target.st_kind <> Unix.S_REG || same legacy target -> `Null
          | _ ->
              `Assoc
                [ ("state", `String (if target = None then "legacy-only" else "split"));
                  ("default_layout", `String (if configured = "" then "legacy" else "redirected")) ]
    with Unix.Unix_error _ | Invalid_argument _ -> `Null

let report t ~origin:(scheme, public_host) ~host ~launch_settings ~launch
    ~runner_settings =
  let mesh_open =
    match
      Launch_install.mesh_executable ~env:t.getenv ~source_dir:t.install_dir
        "mesh-open"
    with
    | Ok p -> p
    | Error e -> failwith (Launch_install.error_message e)
  in
  let paths =
    `Assoc
      [
        ("config_dir", `String (path t.conf_dir));
        ("runtime_dir", `String (parent (parent t.pty_socket)));
        ("host_socket", `String (path t.pty_socket));
        ("host_socket_present", `Bool (exists t.pty_socket));
        ("cache_dir", `String (path t.cache_dir));
        ("uploads_dir", `String (join t.cache_dir "uploads"));
        ("install_dir", `String t.install_dir);
        ("bin_dir", `String t.bin_dir);
        ("launch_settings", opt_string (Launch_settings.source launch_settings));
        ("mesh_open", `String mesh_open);
        ( "mesh_open_present",
          `Bool
            (is_file mesh_open
            &&
            match Unix.access mesh_open [ Unix.X_OK ] with
            | () -> true
            | exception Unix.Unix_error _ -> false) );
        ("mesh_open_on_path", opt_string (which t "mesh-open"));
        ("board_mcp", `String t.board);
        ("board_mcp_present", `Bool (is_executable t.board));
      ]
  in
  let version =
    let client = (Client_version.current t.client_version :> string) in
    let name = basename t.install_dir in
    let release =
      match release_identity ~install_dir:t.install_dir with
      | `Assoc l -> l
      | _ -> []
    in
    `Assoc
      ([
         ("client", `String client);
         ("install_name", if name = "" then `Null else `String name);
       ]
      @ release)
  in
  let host_name =
    match String.index_opt public_host ':' with
    | Some i -> String.sub public_host 0 i
    | None -> public_host
  in
  `Assoc
    [
      ("paths", paths);
      ("version", version);
      ("capabilities", `Assoc [ ("account_settings", `Bool true) ]);
      ("host", host);
      ("agents", `List (agents t launch_settings));
      ("client_capabilities", Client_registry.client_capabilities Mesh_clients.registry);
      ("launch", launch);
      ("runner_settings", runner_settings);
      ("claude_config_layout", claude_config_layout ~getenv:t.getenv);
      ( "network",
        `Assoc
          [
            ("port", `Int t.port);
            ("listen_host", `String t.listen_host);
            ( "loopback_only",
              `Bool (List.mem t.listen_host [ "127.0.0.1"; "::1"; "localhost" ])
            );
            ("trust_proxy", `Bool t.trust_proxy);
            ( "request_scheme",
              `String
                (match scheme with
                | Request_view.Http -> "http"
                | Request_view.Https -> "https") );
            ("request_host", `String public_host);
            ( "tailscale",
              `String
                (if String.ends_with ~suffix:".ts.net" host_name then "inferred"
                 else "not-seen") );
          ] );
      ( "notifications",
        `Assoc
          [
            ("vapid_key_present", `Bool (exists (join t.conf_dir "vapid.pem")));
            ("subscriptions", `Int (subscriptions t));
          ] );
    ]
