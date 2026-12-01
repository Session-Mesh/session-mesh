(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type attached =
  | Attached of Attach_session.outcome
  | Attach_failed of Pty_host.failure

type env = {
  host : Pty_host.t;
  getenv : string -> string option;
  pid : int;
  parent : int -> int option;
  hint : Attach_text.start_hint;
  home : string;
  cwd : unit -> string;
  both_terminals : unit -> bool;
  organize : unit -> Organize_core.data;
  read_token : unit -> (string, string) result;
  fresh_nonce : unit -> (Session_credentials.nonce, string) result;
  attach : name:string -> attached;
  out : string -> unit;
  err : string -> unit;
}

exception Exit_with of int

let fail env message =
  env.err message;
  raise (Exit_with 1)

let host_failure env = function
  | Pty_host.Unreachable _ ->
      fail env
        (Printf.sprintf "mesh-attach: ptyhost is not responding (%s)"
           (Attach_text.start_hint_text env.hint))
  | Pty_host.Protocol message -> fail env ("mesh-attach: " ^ message)

let sessions_of env =
  match Pty_host.list_sessions env.host with
  | Ok sessions -> sessions
  | Error e -> host_failure env e

let new_session_request ~name ~cwd ~token =
  let env, meta =
    match token with
    | Some (session_token, nonce) ->
        ( `Assoc
            [
              ("MESH_SESSION", `String name);
              ("MESH_SESSION_TOKEN", `String session_token);
            ],
          `Assoc
            [ ("nonce", `String (Session_credentials.nonce_to_string nonce)) ]
        )
    | None -> (`Assoc [], `Assoc [])
  in
  `Assoc
    [
      ("op", `String "new");
      ("name", `String name);
      ("cwd", `String cwd);
      ("command", `Null);
      ("env", env);
      ("meta", meta);
    ]

(* localmesh.session_env: no readable master token and the session has no session token. *)
let session_credentials env name =
  match env.read_token () with
  | Error _ -> None
  | Ok text when not (String.is_valid_utf_8 text) ->
      fail env "mesh-attach: session-mesh token is not valid UTF-8"
  | Ok text -> (
      match env.fresh_nonce () with
      | Error message -> fail env ("mesh-attach: " ^ message)
      | Ok nonce ->
          let master = Mesh_python_text.unicode_strip text in
          Some (Session_credentials.issue ~master ~name ~nonce, nonce))

(* A new session under a free name. Several terminals opening at once race for the same name:
   on "name taken", try the next. *)
let create env ~base ~cwd =
  let rec attempt left =
    if left = 0 then (
      env.err "mesh-attach: no free name";
      None)
    else
      let taken =
        List.map (fun (s : Pty_host.session) -> s.name) (sessions_of env)
      in
      let name = Attach_text.unique_name ~taken base in
      let token = session_credentials env name in
      match env.host.request (new_session_request ~name ~cwd ~token) with
      | Error e -> host_failure env e
      | Ok (`Assoc fields) ->
          if
            Py_value.truthy
              (Option.value (List.assoc_opt "ok" fields) ~default:`Null)
          then Some name
          else
            let error = List.assoc_opt "error" fields in
            let text =
              match error with Some v -> Py_value.str v | None -> ""
            in
            let contains =
              let n = String.length text
              and k = String.length Attach_text.name_taken in
              let rec at i =
                i + k <= n
                && (String.sub text i k = Attach_text.name_taken || at (i + 1))
              in
              at 0
            in
            if contains then attempt (left - 1)
            else (
              env.err
                ("mesh-attach: "
                ^ match error with Some v -> Py_value.str v | None -> "None");
              None)
      | Ok _ ->
          fail env
            "mesh-attach: the PTY host's answer to a new session is not an \
             object"
  in
  attempt 20

let current_session env sessions =
  let shells =
    List.fold_left
      (fun acc (s : Pty_host.session) ->
        match Pty_host.require s.pid ~field:"pid" with
        | Ok pid -> (pid, s.name) :: List.remove_assoc pid acc
        | Error e -> host_failure env e)
      [] sessions
  in
  Current_session.find ~shells ~parent:env.parent ~pid:env.pid
    ~named:(env.getenv "MESH_SESSION")

let list_sessions env sessions =
  let data = env.organize () in
  if not (Organize_view.entries_are_objects data) then
    fail env "mesh-attach: mesh.json holds an entry that is not an object";
  List.iter
    (fun (s : Pty_host.session) ->
      let need field v =
        match Pty_host.require v ~field with
        | Ok v -> v
        | Error e -> host_failure env e
      in
      let cwd = need "cwd" s.cwd and attached = need "attached" s.attached in
      let shown = Organize_view.shown data s.name in
      env.out
        (Attach_text.list_line ~home:env.home
           {
             name = s.name;
             cwd;
             attached = Py_value.str attached;
             label = shown.label;
             folder = shown.folder;
           }))
    sessions

let finish env = function
  | Attach_failed e -> host_failure env e
  | Attached Attach_session.Detached -> 0
  | Attached Host_lost ->
      env.err
        "mesh-attach: connection to ptyhost lost (the session may still be \
         there: mesh-attach -l)";
      Attach_text.lost_status
  | Attached Interrupted -> 130

let in_terminal env =
  if not (env.both_terminals ()) then
    fail env "mesh-attach: run it in a terminal"

let run_command env = function
  | Attach_text.Help ->
      env.out Attach_text.help;
      0
  | List_sessions ->
      list_sessions env (sessions_of env);
      0
  | Attach name ->
      let sessions = sessions_of env in
      in_terminal env;
      if
        not (List.exists (fun (s : Pty_host.session) -> s.name = name) sessions)
      then
        fail env
          (Printf.sprintf
             "mesh-attach: no session \xe2\x80\x9c%s\xe2\x80\x9d (mesh-attach \
              -l)"
             name);
      if current_session env sessions = Some name then
        fail env
          (Printf.sprintf
             "mesh-attach: \xe2\x80\x9c%s\xe2\x80\x9d is the session you are \
              already in"
             name);
      finish env (env.attach ~name)
  | New_session -> (
      ignore (sessions_of env);
      in_terminal env;
      let cwd = env.cwd () in
      match create env ~base:(Attach_text.base_name ~cwd) ~cwd with
      | None -> 1
      | Some name -> finish env (env.attach ~name))

let run env args =
  try run_command env (Attach_text.command_of_args args)
  with Exit_with status -> status
