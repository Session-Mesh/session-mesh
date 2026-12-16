(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Lh_types
open Lh_common

type runtime = { executable : Abs_path.t; overlay : Abs_path.t }

let unavailable text =
  Error (Lh_error.Http { status = Service_unavailable; text })

let ( let* ) = Result.bind
let truthy = function Some v when v <> "" -> Some v | Some _ | None -> None

(* _VERSION: [v]N.N.N, each N 0 or without a leading zero. *)
let parse_version s =
  let s =
    if String.length s > 0 && s.[0] = 'v' then
      String.sub s 1 (String.length s - 1)
    else s
  in
  let number n =
    n <> ""
    && String.for_all (fun c -> c >= '0' && c <= '9') n
    && (n = "0" || n.[0] <> '0')
  in
  match String.split_on_char '.' s with
  | [ a; b; c ] when number a && number b && number c -> Some (a, b, c)
  | _ -> None

(* Decimal strings without leading zeros: longer is larger. *)
let compare_num a b =
  match compare (String.length a) (String.length b) with
  | 0 -> compare a b
  | c -> c

let older (a, b, c) =
  match compare_num a "1" with
  | 0 -> (
      match compare_num b "3" with 0 -> compare_num c "0" < 0 | x -> x < 0)
  | x -> x < 0

let binary (c : config) env =
  let sys = c.sys in
  let home =
    match truthy (Env.find env "HOME") with Some h -> h | None -> sys.home ()
  in
  let path = Option.value ~default:"/usr/bin:/bin" (Env.find env "PATH") in
  let search =
    String.concat ":"
      (List.map (abspath sys)
         (path_join home ".local/bin" :: String.split_on_char ':' path))
  in
  match which sys "pi" ~path:search with
  | None -> unavailable "Pi not found in ~/.local/bin or PATH"
  | Some found -> (
      let executable = abspath sys found in
      let probe =
        [ ("HOME", home); ("PATH", search) ]
        @
        match truthy (Env.find env "PI_CODING_AGENT_DIR") with
        | Some d -> [ ("PI_CODING_AGENT_DIR", d) ]
        | None -> []
      in
      match
        sys.run
          ~argv:[ executable; "--version" ]
          ~env:probe ~cwd:"/" ~timeout:3.
      with
      | Error Run_failed -> unavailable "Could not check the Pi version"
      | Error Undecodable ->
          Error
            (Lh_error.Crash
               "UnicodeDecodeError: Pi's version output is not UTF-8")
      | Ok out -> (
          match parse_version (Launch_text.strip out) with
          | None ->
              unavailable
                "Unknown Pi version; Mesh MCP requires Pi 1.3.0 or later"
          | Some ((a, b, c) as v) when older v ->
              unavailable
                (Printf.sprintf
                   "Pi %s.%s.%s does not support Mesh MCP; Pi 1.3.0 or later \
                    required"
                   a b c)
          | Some _ -> Ok executable))

exception Os of Lh_os_error.t
exception Invalid

let os = function Ok v -> v | Error e -> raise (Os e)

let read_ambient (sys : Lh_sys.t) path =
  if is_dir sys path then raise (Os (Lh_os_error.make Unix.EISDIR path))
  else
    match os (sys.open_read path ~max:(1 lsl 30)) with
    | Directory_fd _ -> raise (Os (Lh_os_error.make Unix.EISDIR path))
    | Not_regular -> raise Invalid
    | Regular { data; _ } -> (
        if not (String.is_valid_utf_8 data) then raise Invalid;
        match Yojson.Safe.from_string data with
        | exception Yojson.Json_error _ -> raise Invalid
        | v -> dict v)

let prepare (c : config) env =
  let sys = c.sys in
  let* executable = binary c env in
  let board = Launch_fs.pathlib_str (Launch_install.board c.install) in
  if not (is_file sys board && sys.access_x board) then
    unavailable ("Mesh MCP server unavailable: " ^ board)
  else
    let home =
      match truthy (Env.find env "HOME") with
      | Some h -> h
      | None -> sys.home ()
    in
    let base =
      match truthy (Env.find env "PI_CODING_AGENT_DIR") with
      | Some d -> Launch_fs.pathlib_str d
      | None -> path_join home ".pi/agent"
    in
    match sys.expanduser base with
    | None ->
        Error
          (Lh_error.Crash "RuntimeError: Could not determine home directory.")
    | Some base -> (
        let sessions = path_join base "sessions" in
        try
          os (mkdir_p sys base 0o700 ~parents:true ~exist_ok:true);
          os (mkdir_p sys sessions 0o700 ~parents:false ~exist_ok:true);
          let ambient = path_join base "mcp.json" in
          let payload =
            if os (pl_exists sys ambient) then
              match read_ambient sys ambient with
              | `Assoc fields -> (
                  match List.assoc_opt "mcpServers" fields with
                  | None | Some (`Assoc _) -> fields
                  | Some _ -> raise Invalid)
              | _ -> raise Invalid
            else []
          in
          let servers =
            match List.assoc_opt "mcpServers" payload with
            | Some (`Assoc s) -> s
            | Some _ | None -> []
          in
          let servers =
            List.fold_left
              (fun servers (s : server) ->
                let name = Server_name.to_string s.name in
                let off =
                  match List.assoc_opt name servers with
                  | Some (`Assoc entry) ->
                      List.assoc_opt "enabled" entry = Some (`Bool false)
                  | Some _ | None -> false
                in
                set name
                  (`Assoc
                     [
                       ("command", `String s.command);
                       ("args", `List (List.map (fun arg -> `String arg) s.args));
                       ( "env",
                         `Assoc (List.map (fun (k, v) -> (k, `String v)) s.env)
                       );
                       ("exposure", `String "direct");
                       ("enabled", `Bool (not off));
                     ])
                  servers)
              servers
              (mesh_servers c Pi ~reach:None ~bridge:(Some board))
          in
          let payload = set "mcpServers" (`Assoc servers) payload in
          let root =
            path_join (Abs_path.to_string c.conf_dir) "pi-agent-overlays"
          in
          os (mkdir_p sys root 0o700 ~parents:true ~exist_ok:true);
          let overlay =
            abspath sys (os (mkdtemp sys ~dir:root ~prefix:"session-"))
          in
          List.iter
            (fun name ->
              if name <> "mcp.json" then
                os
                  (sys.symlink ~target:(path_join base name)
                     (path_join overlay name)))
            (os (sys.readdir base));
          os
            (sys.write_new
               (path_join overlay "mcp.json")
               ~perm:0o600
               (dumps (`Assoc payload) ^ "\n"));
          match (Abs_path.of_string executable, Abs_path.of_string overlay) with
          | Some executable, Some overlay -> Ok { executable; overlay }
          | _ -> Error (Lh_error.Crash "a relative Pi path")
        with
        | Invalid -> unavailable "Invalid Pi MCP configuration"
        | Os e ->
            unavailable
              ("Could not prepare Mesh MCP for Pi: " ^ Lh_os_error.strerror e))

let pi_runtime c env = prepare c env
