(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_wake_types

type t =
  | Delivers of {
      argv : string list;
      cwd : string;
      env : (string * string) list;
    }
  | Launch of {
      command : string;
      nonce : Nonce.t;
      directory : Abs_path.t;
      cwd : string;
      env : (string * string) list;
      board : Mesh_claude_wake.board_entry;
    }
  | Clear_socket of { directory : Abs_path.t; nonce : Nonce.t }
  | Socket_path of { directory : Abs_path.t; nonce : Nonce.t }
  | Capability of {
      agent : Mesh_agentcap.agent;
      feature : Mesh_agentcap.feature;
    }
  | Entry_args of { agent : Mesh_agentcap.agent; argv : string list }
  | Shell_command_index of { argv : string list }
  | Unrepresentable of verdict_op

and verdict_op = Delivers_op | Launch_op

let ( let* ) = Result.bind

let fields_of = function
  | `Assoc f -> Ok f
  | _ -> Error "the request is not an object"

let field fields name =
  match List.filter (fun (k, _) -> k = name) fields with
  | [ (_, v) ] -> Ok v
  | [] -> Error ("missing field " ^ name)
  | _ :: _ :: _ ->
      (* Unreachable: Mesh_strict_json.decode refuses duplicated keys. *)
      Error ("duplicated field " ^ name)

let str fields name =
  let* v = field fields name in
  match v with `String s -> Ok s | _ -> Error (name ^ " is not a string")

let strings fields name =
  let* v = field fields name in
  match v with
  | `List l ->
      List.fold_right
        (fun x acc ->
          match (x, acc) with
          | `String s, Ok r -> Ok (s :: r)
          | _, (Error _ as e) -> e
          | _ -> Error (name ^ " holds a non-string"))
        l (Ok [])
  | _ -> Error (name ^ " is not a list")

let env_of fields =
  let* v = field fields "env" in
  match v with
  | `Assoc l ->
      List.fold_right
        (fun (k, x) acc ->
          match (x, acc) with
          | `String s, Ok r -> Ok ((k, s) :: r)
          | _, (Error _ as e) -> e
          | _ -> Error "env holds a non-string")
        l (Ok [])
  | _ -> Error "env is not an object"

let abs_path fields name =
  let* s = str fields name in
  match Abs_path.of_string s with
  | Some p -> Ok p
  | None -> Error (name ^ " is not an absolute path")

let nonce fields =
  let* s = str fields "nonce" in
  match Nonce.of_string s with
  | Some n -> Ok n
  | None -> Error "nonce is not 32 lowercase hex digits"

let agent fields =
  let* s = str fields "agent" in
  match Mesh_agentcap.agent_of_string s with
  | Some a -> Ok a
  | None -> Error ("unknown agent " ^ s)

let only fields allowed =
  match List.find_opt (fun (k, _) -> not (List.mem k allowed)) fields with
  | Some (k, _) -> Error ("unknown field " ^ k)
  | None -> Ok ()

let max_request_bytes = 4 * 1024 * 1024

(* The operation of a request that is valid JSON without repeated keys but
   holds a lone surrogate: only [op] is read, an ASCII name that no surrogate
   can make; every other field is left unread. *)
let unrepresentable text =
  match
    Mesh_strict_json.decode Settings_file ~max_bytes:max_request_bytes text
  with
  | Ok (`Assoc fields) -> (
      match List.assoc_opt "op" fields with
      | Some (`String "delivers") -> Ok (Unrepresentable Delivers_op)
      | Some (`String "launch") -> Ok (Unrepresentable Launch_op)
      | Some _ | None ->
          Error (Mesh_strict_json.error_message Lone_surrogate))
  | Ok _ | Error _ -> Error (Mesh_strict_json.error_message Lone_surrogate)

let decode text =
  (* A closed request: strict JSON, and a key given twice, at any depth, is a
     refusal rather than the last one silently winning. *)
  match
    Mesh_strict_json.decode Request_frame ~max_bytes:max_request_bytes text
  with
  | Error Lone_surrogate -> unrepresentable text
  | Error (Invalid _ as e) -> Error (Mesh_strict_json.error_message e)
  | Ok json -> (
      let* fields = fields_of json in
      let* op = str fields "op" in
      match op with
      | "delivers" ->
          let* () = only fields [ "op"; "argv"; "cwd"; "env" ] in
          let* argv = strings fields "argv" in
          let* cwd = str fields "cwd" in
          let* env = env_of fields in
          Ok (Delivers { argv; cwd; env })
      | "launch" ->
          let* () =
            only fields
              [
                "op";
                "command";
                "nonce";
                "directory";
                "cwd";
                "env";
                "board_entry";
              ]
          in
          let* command = str fields "command" in
          let* nonce = nonce fields in
          let* directory = abs_path fields "directory" in
          let* cwd = str fields "cwd" in
          let* env = env_of fields in
          let* b = field fields "board_entry" in
          let* board =
            match b with
            | `Bool true -> Ok Mesh_claude_wake.Board_entry_present
            | `Bool false -> Ok Mesh_claude_wake.Board_entry_absent
            | _ -> Error "board_entry is not a boolean"
          in
          Ok (Launch { command; nonce; directory; cwd; env; board })
      | "clear-socket" ->
          let* () = only fields [ "op"; "nonce"; "directory" ] in
          let* directory = abs_path fields "directory" in
          let* nonce = nonce fields in
          Ok (Clear_socket { directory; nonce })
      | "socket-path" ->
          let* () = only fields [ "op"; "nonce"; "directory" ] in
          let* directory = abs_path fields "directory" in
          let* nonce = nonce fields in
          Ok (Socket_path { directory; nonce })
      | "capability" -> (
          let* () = only fields [ "op"; "agent"; "feature" ] in
          let* agent = agent fields in
          let* f = str fields "feature" in
          match Mesh_agentcap.feature_of_string f with
          | Some feature -> Ok (Capability { agent; feature })
          | None -> Error ("unknown feature " ^ f))
      | "entry-args" ->
          let* () = only fields [ "op"; "agent"; "argv" ] in
          let* agent = agent fields in
          let* argv = strings fields "argv" in
          Ok (Entry_args { agent; argv })
      | "shell-command-index" ->
          let* () = only fields [ "op"; "argv" ] in
          let* argv = strings fields "argv" in
          Ok (Shell_command_index { argv })
      | other -> Error ("unknown operation " ^ other))

let refusal_name : refusal -> string = function
  | Unreadable p -> "unreadable:" ^ p
  | Unrecognised_value _ -> "unrecognised_value"
  | Project_tightens _ -> "project_tightens"
  | Setting_is Setting.Accept -> "accept"
  | Setting_is Setting.Hold -> "hold"
  | Setting_is Setting.Refuse -> "refuse"
  | Bypass_without_accept -> "bypass_without_accept"
  | Moves_project_root -> "moves_project_root"

let kept_name : Mesh_claude_wake.kept -> string = function
  | Not_claude -> "not_claude"
  | Has_socket_option -> "has_socket_option"
  | Unparsable_command -> "unparsable_command"
  | Version_unsupported -> "version_unsupported"
  | No_board_entry -> "no_board_entry"
  | Policy_refuses r -> "policy:" ^ refusal_name r
  | No_socket_path -> "no_socket_path"
  | Directory_not_private -> "directory_not_private"
  | Launch_failed -> "launch_failed"

let words l = `List (List.map (fun s -> `String s) l)
let unrepresentable_reason = "unrepresentable_text"

let failure_answer request e =
  let error = ("error", `String (Printexc.to_string e)) in
  match request with
  | Delivers _ | Unrepresentable Delivers_op ->
      `Assoc [ ("delivers", `Bool false); ("reason", `String "error"); error ]
  | Launch { command; _ } ->
      `Assoc
        [
          ("command", `String command);
          ("socket", `Bool false);
          ("reason", `String "error");
          error;
        ]
  | Unrepresentable Launch_op ->
      `Assoc [ ("socket", `Bool false); ("reason", `String "error"); error ]
  | Clear_socket _ -> `Assoc [ ("cleared", `Bool false); error ]
  | Socket_path _ -> `Assoc [ ("path", `Null); error ]
  | Capability _ | Entry_args _ | Shell_command_index _ -> `Assoc [ error ]

let run request =
  try
    match request with
    | Unrepresentable Delivers_op ->
        `Assoc
          [
            ("delivers", `Bool false);
            ("reason", `String unrepresentable_reason);
          ]
    | Unrepresentable Launch_op ->
        (* The command cannot be written back as it was given: the caller
           keeps its own. *)
        `Assoc
          [
            ("socket", `Bool false); ("reason", `String unrepresentable_reason);
          ]
    | Delivers { argv; cwd; env } -> (
        let ctx = Mesh_claude_policy.default_context ~session_env:env in
        match Mesh_claude_policy.evaluate ctx ~argv ~cwd with
        | Delivers_automatically -> `Assoc [ ("delivers", `Bool true) ]
        | Typed_notice r ->
            `Assoc
              [
                ("delivers", `Bool false); ("reason", `String (refusal_name r));
              ])
    | Launch { command; nonce; directory; cwd; env; board } -> (
        let context = Mesh_claude_policy.default_context ~session_env:env in
        match
          Mesh_claude_wake.launch_command ~context ~command ~nonce ~directory
            ~cwd ~board
        with
        | Socket_added c ->
            `Assoc [ ("command", `String c); ("socket", `Bool true) ]
        | Kept k ->
            `Assoc
              [
                ("command", `String command);
                ("socket", `Bool false);
                ("reason", `String (kept_name k));
              ])
    | Clear_socket { directory; nonce } -> (
        match Mesh_claude_wake.ensure_directory_if_present directory with
        | None -> `Assoc [ ("cleared", `Bool false) ]
        | Some dir ->
            Mesh_claude_wake.clear_socket dir nonce;
            `Assoc [ ("cleared", `Bool true) ])
    | Socket_path { directory; nonce } -> (
        (* Only a directory checked private holds a socket path. *)
        match
          Option.bind
            (Mesh_claude_wake.ensure_directory_if_present directory)
            (fun dir -> Mesh_claude_wake.socket_path dir nonce)
        with
        | Some p -> `Assoc [ ("path", `String (Socket_path.to_string p)) ]
        | None -> `Assoc [ ("path", `Null) ])
    | Capability { agent; feature } ->
        `Assoc
          [
            ( "status",
              `String
                (Mesh_agentcap.status_name (Mesh_agentcap.status agent feature))
            );
          ]
    | Entry_args { agent; argv } -> (
        match Mesh_agentcap.entry_args agent argv with
        | Some r -> `Assoc [ ("args", words r) ]
        | None -> `Assoc [ ("args", `Null) ])
    | Shell_command_index { argv } -> (
        match Mesh_agentcap.shell_command_index argv with
        | Some i -> `Assoc [ ("index", `Int i) ]
        | None -> `Assoc [ ("index", `Null) ])
  with e -> failure_answer request e
