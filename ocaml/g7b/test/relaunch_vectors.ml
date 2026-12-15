(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Double

module Env = struct
  include Host
  include Clock

  type context = json

  let client_policy = Client_registry.policy Mesh_clients.registry

  let context_env c = field c "env"
  let context_revision c = match field c "context_revision" with `String s -> s | _ -> ""
  let context_id c = match field c "id" with `String s -> s | _ -> ""
  let default_launch_context agent =
    record [ `String "default_launch_context"; str_opt agent ];
    Result.map (function `Null -> None | c -> Some c) (outcome (stub "default_launch_context"))
  let is_home_directory cwd = cwd = "/home/user"
  let native_profile_mode () = G7b_py.truthy (field !case "native")

  let new_nonce () =
    record [ `String "new_nonce" ];
    match outcome (stub "new_nonce") with Ok (`String s) -> s | _ -> "nonce"

  let new_fence_id () =
    record [ `String "new_fence_id" ];
    match outcome (stub "new_fence_id") with Ok (`String s) -> s | _ -> "fence"

  let restart_profile_context ~source:_ ~account ~known_agent ~switch =
    record [ `String "restart_profile_context"; str_opt account; `String known_agent; `Bool switch ];
    Result.map (function `Null -> None | c -> Some c) (outcome (stub "restart_profile_context"))

  let profile_launch_context ~account ~known_agent ~revision =
    record [ `String "profile_launch_context"; str_opt account; `String known_agent; `String revision ];
    unit_of (stub "profile_launch_context")

  let account_environment account agent =
    record [ `String "account_environment"; str_opt account; `String agent ];
    Result.map (function `Null -> `Assoc [] | e -> e) (outcome (stub "account_environment"))

  let switch_root_identity c =
    record [ `String "switch_root_identity"; field c "id" ];
    outcome (stub "switch_root_identity")

  let switch_profile_context ~id ~known_agent ~revision ?observed ?source () =
    let bound =
      match (observed, source) with
      | None, None -> []
      | _ ->
          let part key = function Some (`Assoc _ as j) -> field j key | Some j -> j | None -> `Null in
          [ part "pid" observed; part "name" source ]
    in
    record ([ `String "switch_profile_context"; `String id; `String known_agent; `String revision ] @ bound);
    outcome (stub "switch_profile_context")

  let default_context_revision ~known_agent env =
    record [ `String "default_context"; `String known_agent; env ];
    match raw_outcome (stub "default_context") with
    | `Raise _ -> Error `Unbound
    | `Ok v -> Ok (match v with `String s -> s | _ -> "")

  let prepared_launch ~known_agent ~command ~cwd context =
    record
      [ `String "prepared_launch"; `String known_agent; `String command; `String cwd;
        (match context with Some c -> c | None -> `Null) ];
    match outcome (stub "prepared_launch") with
    | Ok (`List [ `String c; n; v ]) -> Ok (c, (match n with `String s -> Some s | _ -> None), vibe_of v)
    | Ok _ -> Ok (command, None, None)
    | Error e -> Error e

  let claude_launch_command ~command ~nonce ~cwd ~account_env =
    record [ `String "claude_launch_command"; `String command; nonce; `String cwd; account_env ];
    match outcome (stub "claude_launch_command") with
    | Ok (`String s) -> Ok s
    | Ok _ -> Ok ("wake " ^ command)
    | Error e -> Error e

  let claude_clear_socket ~nonce =
    record [ `String "claude_clear_socket"; nonce ];
    unit_of (stub "claude_clear_socket")

  (* Preserve recorded legacy effect names, without adding trace events for
     declarations whose activation and cleanup are identities. *)
  let activate_command ~known_agent ~command ~nonce ~cwd ~account_env =
    if known_agent = "claude" then claude_launch_command ~command ~nonce ~cwd ~account_env
    else Ok command
  let clear_session ~known_agent ~nonce =
    if known_agent = "claude" then claude_clear_socket ~nonce else Ok ()

  let profile_command command c _agent = Printf.sprintf "%s [ctx:%s]" command (context_id c)
  let with_account = with_account

  let arrangement_of name created =
    record [ `String "arrangement_of"; `String name; created ];
    match outcome (stub "arrangement_of") with
    | Error Cancelled -> Error G7b_error.Cancelled
    | Ok `Null | Error _ -> Ok None
    | Ok a -> Ok (Some a)

  let organize_carry ~source:(n, c) ~target:(n', c') saved =
    record
      [ `String "organize_carry"; `List [ `String n; c ]; `List [ `String n'; c' ];
        (match saved with Some s -> s | None -> `Null) ];
    unit_of (stub "organize_carry")

  let new_session (s : G7b_launch.start) =
    record [ `String "new_session"; G7b_launch.start_to_json s ];
    match outcome (stub "new_session") with
    | Ok (`String n) -> Ok n
    | Ok _ -> Ok s.base
    | Error e -> Error e

  let save_fence ~request_id fence =
    record [ `String "save_fence"; `String request_id; fence ];
    unit_of (stub "save_fence")

  let forget_fence ~request_id = record [ `String "forget_fence"; `String request_id ]
  let log _ = ()

  (* The release itself: test_holder_window.ml runs the carry on a real
     registry. *)
  type hold = unit -> unit

  let hold_across_stop ~source:_ ~created:_ =
    hold_event "hold";
    Ok ignore

  let release_hold release =
    hold_event "release";
    release ()

  let keep_hold _ = hold_event "keep"

  (* native switch *)
  let context_json c = c

  let describe_with_hooks listed =
    record [ `String "describe"; `List (List.map (fun i -> field i "name") listed) ];
    match outcome (stub "describe") with
    | Ok (`Assoc _ as d) -> Ok d
    | Ok _ -> Ok (`Assoc [ ("mesh", `List []); ("external", `List []) ])
    | Error e -> Error e

  let proc_start pid =
    record [ `String "proc_start"; pid ];
    match outcome (stub "proc_start") with Ok v -> v | Error _ -> `Int 0

  let unbound o f =
    match raw_outcome o with
    | `Raise (`String "unbound") -> Error `Unbound
    | `Raise e -> Error (`Failed (error_of e))
    | `Ok v -> f v

  let process_environment pid =
    record [ `String "process_environment"; pid ];
    unbound (stub "process_environment") (function
      | `List [ v; a ] -> Ok (v, a)
      | _ -> Error (`Failed (G7b_error.Crash "cannot unpack")))

  let read_opencode_route address identity =
    record [ `String "read_opencode_route"; address; identity ];
    unbound (stub "read_opencode_route") (fun v -> Ok v)

  let accounts_program name request =
    record [ `String "accounts_program"; `String name; request ];
    outcome (stub "accounts_program")

  let resume_argv ~kind ~session_id ~original_command:_ _context =
    record [ `String "resume_argv"; session_id ];
    match outcome (stub "resume_argv") with
    | Ok (`List l) -> Ok (List.filter_map (function `String w -> Some w | _ -> None) l)
    | Ok _ -> Ok [ kind; "--resume"; G7b_py.to_str session_id ]
    | Error e -> Error e

  type resume_runtime = json
  let pi_runtime c =
    record [ `String "pi_runtime"; field c "id" ];
    match outcome (stub "pi_runtime") with Ok `Null -> Ok (`String "runtime") | other -> other

  let pi_command command runtime session_dir =
    record [ `String "pi_command"; `String command; runtime; session_dir ];
    match outcome (stub "pi_command") with
    | Ok (`String c) -> Ok c
    | Ok _ -> Ok (command ^ " --pi")
    | Error e -> Error e

  let opencode_command ~command ~cwd c =
    record [ `String "opencode_command"; `String command; `String cwd; field c "id"; `Bool false ];
    match outcome (stub "opencode_command") with
    | Ok (`List [ `String c; n ]) -> Ok (c, match n with `String n -> Some n | _ -> None)
    | Ok _ -> Ok (command ^ " --oc", None)
    | Error e -> Error e

  let prepare_resume_runtime ~known_agent:_ c = pi_runtime c
  let resume_runtime_command = pi_command
  let receipt_command ~known_agent:_ ~command ~cwd c = opencode_command ~command ~cwd c

  let opencode_peer_matches ~identity ~observed ~shell_pid ~unset:_ _c =
    record [ `String "peer_matches"; identity; observed; shell_pid ];
    Result.map G7b_py.truthy (outcome (stub "peer_matches"))

  let read_receipt_route ~known_agent:_ address identity = read_opencode_route address identity
  let receipt_peer_matches ~known_agent:_ ~identity ~observed ~shell_pid context =
    let _env = G7b_py.item context "env" in
    let unset = G7b_py.list_items (G7b_py.item context "unset")
      |> List.filter (fun key -> not (G7b_py.eq key (`String "OPENCODE_CONFIG_CONTENT"))) in
    opencode_peer_matches ~identity ~observed ~shell_pid ~unset context

  let write_checkpoint ~request_id evidence =
    record [ `String "write_checkpoint"; `String (Digestif.SHA256.(to_hex (digest_string request_id)) ^ ".checkpoint"); evidence ];
    unit_of (stub "write_checkpoint")

  let resume_listener ~operation ~conversation ~verify_peer body =
    record [ `String "listener"; `String operation; `String conversation ];
    match body "sock" with
    | Error e -> Error e
    | Ok () -> (
        record [ `String "listener_report" ];
        match outcome (stub "listener_report") with
        | Error e -> Error e
        | Ok peers ->
            let rec go = function
              | [] -> Error (G7b_error.Crash "TimeoutError")
              | p :: rest -> (
                  match verify_peer p with
                  | Ok true -> Ok ()
                  | Error G7b_error.Cancelled -> Error G7b_error.Cancelled
                  | Ok false | Error _ -> go rest)
            in
            go (match peers with `List l -> l | _ -> []))
end

module R = G7b_relaunch.Make (Env)

let s j k = match field j k with `String s -> s | _ -> ""
let so j k = match field j k with `String s -> Some s | _ -> None
let jo j k = match field j k with `Null -> None | v -> Some v

let guard_of args =
  if G7b_py.truthy (field args "settings_guard") then
    Some
      (fun () ->
        record [ `String "settings_guard" ];
        unit_of (stub "settings_guard"))
  else None

let switch_of args : json G7b_relaunch.switch option =
  match field args "switch" with
  | `Assoc _ as sw ->
      Some
        (Legacy {
          target = so sw "target";
          carry =
            (fun () ->
              record [ `String "carry" ];
              unit_of (stub "carry"));
        })
  | _ -> None

let run c : json =
  reset c;
  let args = field c "args" in
  let phase = phase_of_case () in
  let source = field args "source" in
  let known_agent = s args "known_agent" in
  let result : (json, G7b_error.t) result =
    match s c "fn" with
    | "stop_agent" ->
        Result.map
          (fun held ->
            R.settle held;
            G7b_relaunch.Held_across_stop.created held)
          (R.stop_agent ?phase ?settings_binding:(jo args "settings_binding") ~source ~known_agent ())
    | "fenced" ->
        let inner = field c "inner" in
        R.fenced ~request_id:(s args "request_id") ~source (fun fence state ->
            record [ `String "inner" ];
            let stopped =
              if G7b_py.truthy (field inner "stop") then
                Result.map R.settle (R.stop_agent ~fence:(fence, state) ~source ~known_agent ())
              else Ok ()
            in
            match stopped with
            | Error e -> Error e
            | Ok () -> (
                match outcome (field inner "then") with
                | Ok (`String n) -> Ok n
                | Ok _ -> Ok "?"
                | Error e -> Error e))
        |> Result.map (fun n -> `String n)
    | "relaunch_in_place" ->
        R.relaunch_in_place ?phase ?switch:(switch_of args) ?settings_guard:(guard_of args)
          ?settings_binding:(jo args "settings_binding") ~source ~cwd:(s args "cwd") ~command:(s args "command")
          ~agent:(so args "agent") ~known_agent ~account:(so args "account") ()
        |> Result.map (fun n -> `String n)
    | "replace_with_new_session" | "replace_session" ->
        let legacy = match switch_of args with Some (Legacy l) -> Some l | Some (Native _) | None -> None in
        let f =
          if s c "fn" = "replace_session" then R.replace_session ?settings_binding:(jo args "settings_binding") ?switch:(switch_of args)
          else R.replace_with_new_session ?switch:legacy
        in
        f ?phase ?settings_guard:(guard_of args) ~old_name:(s source "name")
          ~old_created:(field source "created") ~base:(s source "name") ~cwd:(s args "cwd")
          ~command:(s args "command") ~agent:(so args "agent") ~known_agent ~account:(so args "account") ~source ()
        |> Result.map (fun n -> `String n)
    | "settings_process_binding" -> R.settings_process_binding ~source (field args "agent")
    | other -> Error (G7b_error.Crash ("unknown fn " ^ other))
  in
  let out = [ ("trace", `List (List.rev !trace)); ("result", result_json result) ] in
  `Assoc
    (out
    @ match phase with Some p -> [ ("phase", `Bool (G7b_launch.Phase.effect_started p)) ] | None -> [])
