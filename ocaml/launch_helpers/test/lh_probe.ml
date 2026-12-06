(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The probe tests/launch-helpers-differential.test.ts runs beside server.py:
   one JSON request on standard input, one launch helper run on the real
   system (Lh_sys.unix) with the process's environment as os.environ, its
   outcome on standard output. The request pins what Python takes from its
   random sources (secrets.token_hex, tempfile's candidate names) and the
   conversations OpenCode's store holds (discover.opencode_session_exists),
   which the Python driver pins the same way; with "real_store": true the
   store of the launch's environment is read instead, as mesh-web reads it.

   The tests that drive a real agent binary take their launch line from here
   too: "pi_line" (the Pi runtime, then the line Launch_effects.pi_command
   builds with the real transcript check), "vibe_value" (the VIBE_MCP_SERVERS
   value around the session token, the user's limits on the board repeated)
   and "board" (where sessions are told to find the board bridge: the
   installation alone, no other request field). *)

open Lh_types

let fail m =
  prerr_endline m;
  exit 2

let field k = function `Assoc f -> List.assoc_opt k f | _ -> None

let str k j =
  match field k j with Some (`String s) -> s | _ -> fail ("missing " ^ k)

let str_opt k j = match field k j with Some (`String s) -> Some s | _ -> None
let bool k j = match field k j with Some (`Bool b) -> b | _ -> false

let strings k j =
  match field k j with
  | Some (`List l) -> List.map (function `String s -> s | _ -> fail k) l
  | _ -> []

let env_of = function
  | `List pairs ->
      Env.of_list
        (List.map
           (function
             | `List [ `String k; `String v ] -> (k, v) | _ -> fail "env")
           pairs)
  | _ -> fail "env"

let queue l =
  let q = ref l in
  fun what () ->
    match !q with
    | x :: rest ->
        q := rest;
        x
    | [] -> fail ("no more " ^ what)

let () =
  let request = Yojson.Safe.from_channel stdin in
  let process_env =
    List.map
      (fun kv ->
        match String.index_opt kv '=' with
        | Some i ->
            (String.sub kv 0 i, String.sub kv (i + 1) (String.length kv - i - 1))
        | None -> (kv, ""))
      (Array.to_list (Unix.environment ()))
  in
  let sessions = strings "sessions" request in
  let home = Mesh_pycompat.expanduser ~environ:Sys.getenv_opt "~" in
  let session_exists =
    if bool "real_store" request then fun id environ ->
      Mesh_agent_discover.opencode_session_exists ~home ~environ id
    else fun id _ -> List.mem id sessions
  in
  let tokens = queue (strings "tokens" request) "tokens" in
  let names = queue (strings "names" request) "names" in
  let base = Lh_sys.unix ~process_env ~opencode_session_exists:session_exists in
  let sys =
    {
      base with
      token_hex = (fun _ -> tokens ());
      candidate_name = (fun () -> names ());
    }
  in
  let source_dir = str "source_dir" request in
  let hooks =
    let ic = open_in_bin (Filename.concat source_dir "agent-hooks.json") in
    let text = really_input_string ic (in_channel_length ic) in
    close_in ic;
    match Launch_json.decode text with
    | Ok v -> v
    | Error _ -> fail "agent-hooks.json"
  in
  let install =
    match
      Launch_install.load
        ~env:(fun k -> List.assoc_opt k process_env)
        ~source_dir ~hooks
    with
    | Ok i -> i
    | Error e -> fail (Launch_install.error_message e)
  in
  if str_opt "op" request = Some "board" then (
    print_string
      (Yojson.Safe.to_string
         (`Assoc [ ("ok", `String (Launch_install.board install)) ]));
    exit 0);
  let abs k =
    match Abs_path.of_string (str k request) with Some p -> p | None -> fail k
  in
  let config =
    {
      install;
      conf_dir = abs "conf_dir";
      port =
        (match Port.of_int (int_of_string (str "port" request)) with
        | Some p -> p
        | None -> fail "port");
      source_dir = abs "source_dir";
      pty_socket = abs "pty_socket";
      linux = bool "linux" request;
      process_env = Env.of_list process_env;
      sys;
    }
  in
  let launch_env =
    match field "env" request with
    | Some `Null | None -> config.process_env
    | Some e -> env_of e
  in
  let line (l : Shell_line.t) = `String (l :> string) in
  let outcome : (Yojson.Safe.t, Lh_error.t) result =
    match str "op" request with
    | "reach" ->
        Ok
          (`List
             (List.map
                (fun (k, v) -> `List [ `String k; `String v ])
                (Lh_common.Reach.to_list (Lh_common.mesh_reach_env config))))
    | "pi" ->
        Result.map
          (fun (r : Lh_pi.runtime) ->
            `List
              [
                `String (Abs_path.to_string r.executable);
                `String (Abs_path.to_string r.overlay);
              ])
          (Lh_pi.pi_runtime config launch_env)
    | "opencode" ->
        let profile =
          match field "profile" request with
          | Some (`Assoc _ as p) ->
              Some
                {
                  Lh_opencode.id = str "id" p;
                  context_revision = str "context_revision" p;
                }
          | _ -> None
        in
        let helper =
          let p =
            Filename.concat
              (Option.value ~default:""
                 (List.assoc_opt "MESH_BIN_DIR" process_env))
              "mesh-platform"
          in
          match Unix.stat p with
          | { st_kind = S_REG; _ } -> Some p
          | _ | (exception Unix.Unix_error _) -> None
        in
        let r =
          {
            (Lh_opencode.default_request config ~command:(str "command" request))
            with
            cwd = Option.value ~default:"/" (str_opt "cwd" request);
            env = launch_env;
            fresh = bool "fresh" request;
            require_v2 = bool "require_v2" request;
            profile;
            require_lock = bool "require_lock" request;
            helper;
          }
        in
        let cache = Lh_opencode.cache () in
        let rounds =
          match field "rounds" request with Some (`Int n) -> n | _ -> 1
        in
        let rec go n =
          let o = Lh_opencode.opencode_command config cache r in
          if n <= 1 then o else go (n - 1)
        in
        Result.map
          (fun (l, notice) ->
            `List
              [
                line l;
                (match notice with
                | Some n -> `String (Lh_opencode.notice_to_string n)
                | None -> `Null);
              ])
          (go rounds)
    | "gemini" ->
        Result.map line
          (Lh_gemini.gemini_command config (str "command" request))
    | "copilot" ->
        Result.map line
          (Lh_copilot.copilot_command config (str "command" request))
    | "vibe" ->
        Result.map
          (fun (v : Lh_vibe.launch) ->
            `List
              [
                line v.command;
                (match v.hooks with
                | Some id -> `String (Lh_vibe.Launch_id.to_string id)
                | None -> `Null);
              ])
          (Lh_vibe.prepare_vibe config (str "command" request)
             ~cwd:(str "cwd" request))
    | "pi_line" -> (
        match Lh_pi.pi_runtime config launch_env with
        | Error e -> Error e
        | Ok runtime -> (
            let extension = Filename.concat source_dir "pi_mesh_wake.mjs" in
            match
              Launch_effects.pi_command ~extension
                ~selected_transcript:(fun path dir ->
                  Restore_launch.selected_pi_transcript
                    ~environ:(Env.to_list launch_env) ~home path dir)
                ~runtime
                ~session_dir:(str_opt "session_dir" request)
                (str "command" request)
            with
            | Ok l -> Ok (`String l)
            | Error (G7b_error.Http h) ->
                Ok
                  (`Assoc
                     [
                       ("status", `Int (G7b_error.code h.status));
                       ("text", `String (G7b_error.text_of h));
                     ])
            | Error e -> Error (Crash (G7b_error.message e))))
    | "vibe_value" -> (
        let limits =
          match
            Lh_vibe.user_limits config ~cwd:(str "cwd" request)
              Server_name.Board
          with
          | Ok l -> Ok [ (Server_name.Board, l) ]
          | Error (Lh_vibe.Vibe_refused text) -> Error text
          | Error Lh_vibe.Home_unknown -> Error "RuntimeError"
        in
        match limits with
        | Error text -> Ok (`Assoc [ ("refused", `String text) ])
        | Ok limits -> (
            match
              Lh_vibe.mcp_value config (Lh_common.mesh_reach_env config) limits
            with
            | Some (before, after) ->
                Ok (`List [ `String before; `String after ])
            | None -> Ok `Null))
    | op -> fail ("unknown op " ^ op)
  in
  let answer =
    match outcome with
    | Ok v -> `Assoc [ ("ok", v) ]
    | Error (Crash m) -> `Assoc [ ("crash", `String m) ]
    | Error (Gemini_settings_refused text) ->
        `Assoc
          [
            ("status", `Int 503); ("text", `String text); ("gemini", `Bool true);
          ]
    | Error (Http _ as e) ->
        `Assoc
          [
            ("status", `Int (Lh_error.code e));
            ("text", `String (Lh_error.text e));
          ]
  in
  print_string (Yojson.Safe.to_string answer)
