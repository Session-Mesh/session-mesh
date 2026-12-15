(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type entry = { preset : string; command : Client_command.t; client : Client_registry.declaration }
type t = { registry : Client_registry.t; entries : entry list }

let create ~registry ~enabled ~commands =
  let entries = List.filter_map (fun (preset, argv) ->
    let client = match Client_registry.named_preset registry preset with
      | Some client -> client
      | None -> invalid_arg "Client_catalogue: unregistered preset" in
    let command = match Client_command.of_argv argv with
      | Some command -> command
      | None -> invalid_arg "Client_catalogue: invalid command" in
    if List.mem preset enabled then Some { preset; command; client } else None) commands in
  let names = List.map (fun entry -> entry.preset) entries in
  if List.length names <> List.length (List.sort_uniq String.compare names) then
    invalid_arg "Client_catalogue: duplicate preset";
  { registry; entries }

let default_commands ~registry ~install =
  let ( let* ) = Result.bind in
  let* commands = List.fold_left (fun result (module C : Client_intf.CLIENT) ->
    let* commands = result in
    List.fold_left (fun result preset ->
      let* commands = result in
      let* command = C.Launch.build install ~preset in
      Ok ((preset, Client_command.argv command) :: commands)) (Ok commands) C.presets)
    (Ok []) (Client_registry.declarations registry) in
  Ok (List.rev commands)

let saved_options stored preset = Option.value (List.assoc_opt preset stored) ~default:[]

let presets t = List.map (fun entry -> entry.preset) t.entries
let entry t preset = List.find_opt (fun entry -> entry.preset = preset) t.entries
let command t preset = Option.map (fun entry -> Launch_shlex.join (Client_command.argv entry.command)) (entry t preset)
let agent_type t preset = Option.map (fun (module C : Client_intf.CLIENT) -> C.name)
  (Client_registry.named_preset t.registry preset)
let resumable t = List.filter_map (fun entry ->
  let module C = (val entry.client) in
  if C.Entry.capability Mesh_agentcap.Resume = Mesh_agentcap.Supported then Some C.name else None) t.entries
  |> List.sort_uniq String.compare

let effective_launch t preset options =
  let missing () = Error (G7b_error.Crash ("KeyError: " ^ preset)) in
  match Client_registry.named_preset t.registry preset with
  | None -> missing ()
  | Some (module C) ->
      match C.Launch.refusal ~preset options with
      | Some refused -> Error (G7b_error.bad_request (Printf.sprintf
          "Launch refused: %s is not allowed in the launch options (it removes the agent's approvals or its sandbox, or it picks its conversation)"
          refused))
      | None -> match entry t preset with
          | Some entry -> Ok (Client_command.argv entry.command @ options)
          | None -> missing ()
