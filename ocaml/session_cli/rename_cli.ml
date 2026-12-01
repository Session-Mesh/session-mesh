(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Folder = struct
  type t = string

  let of_argument s =
    match Mesh_python_text.unicode_strip s with
    | "" -> None
    | folder -> Some folder

  let to_string t = t
end

module Label = struct
  type t = string

  let of_words words = String.concat " " words
  let default = ""
  let is_default t = t = ""
  let to_string t = t
end

type operation =
  | Folder_add of Folder.t
  | Move of { session : string; folder : Folder.t option }
  | Rename of { session : string; label : Label.t }

let operation_json = function
  | Folder_add folder ->
      `Assoc
        [
          ("op", `String "folder-add");
          ("name", `String (Folder.to_string folder));
        ]
  | Move { session; folder } ->
      `Assoc
        [
          ("op", `String "move");
          ("id", `String session);
          ( "folder",
            match folder with
            | Some f -> `String (Folder.to_string f)
            | None -> `Null );
          ("before", `Null);
        ]
  | Rename { session; label } ->
      `Assoc
        [
          ("op", `String "rename");
          ("id", `String session);
          ("label", `String (Label.to_string label));
        ]

let operation_text op = Py_json.dumps (operation_json op)

type env = {
  host : Pty_host.t;
  getenv : string -> string option;
  pid : int;
  parent : int -> int option;
  read_token : unit -> (string, string) result;
  post : token:string -> body:string -> Mesh_local_http.outcome;
  port_error : unit -> string option;
  out : string -> unit;
  err : string -> unit;
}

(* sys.exit(message): the message on standard error, status 1. *)
exception Exit_with of int

let die env message =
  env.err (message ^ "\n");
  raise (Exit_with 1)

let organize env op =
  let token =
    match env.read_token () with
    | Ok text when String.is_valid_utf_8 text ->
        Mesh_python_text.unicode_strip text
    | Ok _ -> die env "mesh-rename: session-mesh token is not valid UTF-8"
    | Error e ->
        die env
          (Printf.sprintf
             "mesh-rename: session-mesh token not found (%s); is session-mesh \
              installed for this user?"
             e)
  in
  (match env.port_error () with Some message -> die env message | None -> ());
  match env.post ~token ~body:(operation_text op) with
  | Mesh_local_http.Success body -> (
      match Mesh_jsonl_value.decode Mesh_jsonl_value.default_limits body with
      | Ok _ -> ()
      | Error _ ->
          die env "mesh-rename: session-mesh is not responding (invalid reply)")
  | Refused { reason; body; _ } ->
      die env ("mesh-rename : " ^ if body = "" then reason else body)
  | Unreadable reason | No_answer reason | Failed reason ->
      die env
        (Printf.sprintf "mesh-rename: session-mesh is not responding (%s)"
           reason)

let host_failure env = function
  | Pty_host.Unreachable _ -> die env "mesh-rename: ptyhost is not responding"
  | Pty_host.Protocol m -> die env ("mesh-rename: " ^ m)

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

let run_parsed env (args : Rename_args.t) =
  let sessions =
    match Pty_host.list_sessions env.host with
    | Ok s -> s
    | Error e -> host_failure env e
  in
  let target =
    match args.session with
    | Some s when s <> "" -> Some s
    | Some _ | None -> current_session env sessions
  in
  let target =
    match target with
    | Some t -> t
    | None ->
        die env
          "mesh-rename: not inside a mesh session; name one with -s \
           (mesh-attach -l)"
  in
  if not (args.names <> [] || args.clear || args.folder <> None) then begin
    env.err Rename_args.usage;
    env.err "mesh-rename: error: give a name, --clear or --folder\n";
    raise (Exit_with 2)
  end;
  (match args.folder with
  | None -> ()
  | Some raw ->
      let folder = Folder.of_argument raw in
      Option.iter (fun f -> organize env (Folder_add f)) folder;
      organize env (Move { session = target; folder });
      env.out
        (match folder with
        | Some f ->
            Printf.sprintf "%s: folder \xe2\x80\x9c%s\xe2\x80\x9d" target
              (Folder.to_string f)
        | None -> target ^ ": no folder"));
  if args.names <> [] || args.clear then begin
    let label =
      if args.clear then Label.default else Label.of_words args.names
    in
    organize env (Rename { session = target; label });
    env.out
      (if Label.is_default label then target ^ ": default name"
       else
         Printf.sprintf "%s: \xe2\x80\x9c%s\xe2\x80\x9d" target
           (Label.to_string label))
  end

let run env args =
  match Rename_args.parse args with
  | Rename_args.Help ->
      env.out
        (String.sub Rename_args.help 0 (String.length Rename_args.help - 1));
      0
  | Usage_error message ->
      env.err Rename_args.usage;
      env.err ("mesh-rename: error: " ^ message ^ "\n");
      2
  | Parsed parsed -> (
      try
        run_parsed env parsed;
        0
      with Exit_with status -> status)
