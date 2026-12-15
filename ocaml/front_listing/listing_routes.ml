(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t
type route = Client_opencode_route.route = { session : string; activity : [ `Idle | `Running | `Pending ] option }

let member = Listing_rows.member

(* dict[key] = value: in place when present, appended otherwise *)
let set key value = function
  | `Assoc fields ->
      if List.mem_assoc key fields then `Assoc (List.map (fun (k, v) -> if k = key then (k, value) else (k, v)) fields)
      else `Assoc (fields @ [ (key, value) ])
  | other -> other

let pop key = function `Assoc fields -> `Assoc (List.remove_assoc key fields) | other -> other

(* ------------------------------------------------------- /proc reads *)

let process_environment = Client_opencode_route.process_environment

(* ------------------------------------------------- read_opencode_route *)

(* The process confirms a configured directory. It cannot supply an arbitrary
   directory for the listing to read. Reject glob metacharacters in this root. *)
let claude_profile ~root pid =
  match process_environment pid [ "CLAUDE_CONFIG_DIR" ] with
  | Some (env, binding)
    when List.assoc_opt "CLAUDE_CONFIG_DIR" env = Some root
         && not (Filename.is_relative root)
         && not (String.exists (function '*' | '?' | '[' -> true | _ -> false) root) ->
      Some (root, binding.process_start)
  | _ -> None

let read_opencode_route ~address ~pid ~process_start =
  let module Client = (val Mesh_clients.find Launch_agent.Agent.Opencode) in
  Client.Observation.route ~address ~pid ~process_start

(* ------------------------------------------------- _apply_opencode_routes *)

let apply_opencode_route read entry =
  let agent = member "agent" entry in
  let qualified =
    member "switch_qualified" entry = `Bool true
    && member "type" agent = `String "opencode"
    && member "foreground" agent = `Bool true
  in
  match (qualified, member "pid" agent) with
  | true, `Int pid -> (
      match process_environment pid [ "MESH_OPENCODE_ROUTE_SOCKET" ] with
      | None -> entry
      | Some (values, binding) -> (
          match List.assoc_opt "MESH_OPENCODE_ROUTE_SOCKET" values with
          | None | Some "" -> entry
          | Some address -> (
              let agent = pop "identity_source" (pop "session_id" agent) in
              match read ~address ~pid:binding.Account_context.pid ~process_start:binding.process_start with
              | None -> set "agent" agent entry
              | Some { session; activity } ->
                  let agent = set "identity_source" (`String "opencode_route") (set "session_id" (`String session) agent) in
                  let entry = if activity = Some `Pending then set "switch_waiting_for" (`String "opencode_inbox") entry else entry in
                  let status = member "status" agent in
                  let truthy = match status with `Null | `String "" -> false | _ -> true in
                  let agent =
                    match activity with
                    | Some `Running when status <> `String "waiting" -> set "status" (`String "busy") agent
                    | (None | Some `Pending) when status = `String "idle" -> pop "status" agent
                    | Some `Idle when not truthy -> set "status" (`String "idle") agent
                    | None | Some (`Idle | `Running | `Pending) -> agent
                  in
                  set "agent" agent entry)))
  | _ -> entry

let apply_opencode_routes ?(read = read_opencode_route) entries =
  if Sys.os_type <> "Unix" || not (Sys.file_exists "/proc/self") then entries
  else List.map (apply_opencode_route read) entries

(* ------------------------------------------------ _apply_history_identity *)

type newest_for = kind:string -> cwd:string -> since:float -> exclude:string list -> string option

let truthy = function `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false | `Float f -> f <> 0. | _ -> true

let apply_history_identity ?(registry = Mesh_clients.registry) (newest_for : newest_for) mesh =
  let history_kind name = match Client_registry.named registry name with
    | Some (module C) -> C.History.identity_from_cwd
    | None -> false
  in
  let rows = Array.of_list mesh in
  let held = Hashtbl.create 8 in
  let wanting = ref [] in
  Array.iteri
    (fun i entry ->
      match member "agent" entry with
      | `Assoc _ as agent -> (
          let kind = member "type" agent in
          let sid = member "session_id" agent in
          if truthy sid then Hashtbl.add held kind sid
          else
            match kind with
            | `String k when history_kind k -> (
                let cwd = if truthy (member "cwd" entry) then member "cwd" entry else member "cwd" agent in
                let started = match member "started" agent with `Int n -> Some (float_of_int n) | `Float f -> Some f | `Bool b -> Some (if b then 1. else 0.) | _ -> None in
                match (cwd, started) with
                | `String c, Some s when c <> "" ->
                    let key = (k, c) in
                    let group = Option.value ~default:[] (List.assoc_opt key !wanting) in
                    wanting := (if group = [] then !wanting @ [ (key, [ (i, s) ]) ] else List.map (fun (k', g) -> if k' = key then (k', g @ [ (i, s) ]) else (k', g)) !wanting)
                | _ -> ())
            | _ -> ())
      | _ -> ())
    rows;
  List.iter
    (fun ((kind, cwd), group) ->
      match group with
      | [ (i, started) ] -> (
          let exclude = List.filter_map (function `String s -> Some s | _ -> None) (Hashtbl.find_all held (`String kind)) in
          match newest_for ~kind ~cwd ~since:(started -. 2.) ~exclude with
          | Some sid when sid <> "" ->
              let agent = member "agent" rows.(i) in
              let agent = set "identity_source" (`String "history_cwd") (set "session_id" (`String sid) agent) in
              rows.(i) <- set "agent" agent rows.(i)
          | Some _ | None -> ())
      | _ -> ())
    !wanting;
  Array.to_list rows
