(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module J = Launch_json

type hook = { event : string; argv : string list }

type server = {
  name : string;
  command : string;
  args : string list;
  env : (string * string) list;
  env_names : string list;
}

type t = {
  event_helper : string;
  claude_tui : string;
  claude_state_events : string list;
  claude_timeout : J.t;
  codex_timeout : string;
  reader : string option;
      (** The project context hook's program; [None] when the switch is off. *)
  project_hooks : (Launch_agent.Agent.t * hook list) list;
      (** The hooks when [reader] is executable. *)
  board : string;
  notes_enabled : bool;
  work : string;
  codex_env_vars : string list;
  work_env_vars : string list;
  state_hooks : (Launch_agent.Agent.t * (string * string option) list) list;
      (** (native event, label) of each agent's [state] subscriptions. *)
  timeouts : (Launch_agent.Agent.t * J.t option) list;
      (** [timeout.value], [None] when the row's timeout is [null]. *)
}

type error =
  | Relative_bin_dir
  | Bad_hook_table of string
  | Switch_unresolved of string

let error_message = function
  | Relative_bin_dir -> "MESH_BIN_DIR must be an absolute directory"
  | Bad_hook_table what -> "agent-hooks.json: " ^ what
  | Switch_unresolved what -> what

exception Bad of string

let join dir name = Launch_fs.pathlib_str (dir ^ "/" ^ name)

let is_file p =
  match Unix.stat p with
  | { Unix.st_kind = Unix.S_REG; _ } -> true
  | _ -> false
  | exception Unix.Unix_error _ -> false

let is_dir p =
  match Unix.stat p with
  | { Unix.st_kind = Unix.S_DIR; _ } -> true
  | _ -> false
  | exception Unix.Unix_error _ -> false

let exists p =
  match Unix.stat p with _ -> true | exception Unix.Unix_error _ -> false

let is_executable p =
  is_file p
  &&
  match Unix.access p [ Unix.X_OK ] with
  | () -> true
  | exception Unix.Unix_error _ -> false

exception Unresolved of string

(* Path(p).resolve() of Python 3.12 (not strict): components in file system
   order, so a symbolic link is followed before a [..] after it; a loop, a NUL
   or a chain too deep is the error Python raises at import. *)
let realpath p =
  match Launch_settings.realpath ~strict:false (Launch_fs.pathlib_str p) with
  | Error message -> raise (Unresolved message)
  | Ok real -> (
      let real = Launch_fs.pathlib_str real in
      match Unix.stat real with
      | exception Unix.Unix_error (Unix.ELOOP, _, _) ->
          raise (Unresolved ("Symlink loop from " ^ real))
      | _ | (exception Unix.Unix_error _) -> real)

let truthy = function Some s when s <> "" -> Some s | _ -> None

let switch_bin ~env ~source_dir =
  match truthy (env "MESH_OPAM_SWITCH") with
  | None -> (
      match truthy (env "OPAM_SWITCH_PREFIX") with
      | Some prefix -> join prefix "bin"
      | None -> join (realpath source_dir) "_opam/bin")
  | Some switch when Launch_text.is_abs switch ->
      let directory = realpath switch in
      if
        (not (exists (join directory "_opam"))) && is_dir (join directory "bin")
      then join directory "bin"
      else join directory "_opam/bin"
  | Some switch ->
      let root =
        match truthy (env "OPAMROOT") with
        | Some r -> r
        | None ->
            join
              (match env "HOME" with
              | Some h -> h
              | None -> (Unix.getpwuid (Unix.getuid ())).pw_dir)
              ".opam"
      in
      join (join root switch) "bin"

let member k = function J.Object fields -> List.assoc_opt k fields | _ -> None

let get k v =
  match member k v with Some x -> x | None -> raise (Bad ("missing " ^ k))

let str = function J.String s -> s | _ -> raise (Bad "a string was expected")
let list = function J.List l -> l | _ -> raise (Bad "a list was expected")

let runtime_bin ~env ~source_dir =
  match truthy (env "MESH_BIN_DIR") with
  | Some d when not (Launch_text.is_abs d) -> Error Relative_bin_dir
  | Some d -> Ok (Launch_fs.normpath d)
  | None -> Ok (join (Launch_fs.normpath source_dir) "bin")

let executable_in ~env ~source_dir runtime_bin name =
  let bundled = join runtime_bin name in
  if truthy (env "MESH_BIN_DIR") <> None || is_file bundled then bundled
  else join (switch_bin ~env ~source_dir) name

let mesh_executable ~env ~source_dir name =
  match runtime_bin ~env ~source_dir with
  | Error e -> Error e
  | Ok bin -> (
      match executable_in ~env ~source_dir bin name with
      | path -> Ok path
      | exception Unresolved what -> Error (Switch_unresolved what))

let load_with_switch ~enabled ~env ~source_dir ~hooks =
  match runtime_bin ~env ~source_dir with
  | Error e -> Error e
  | Ok runtime_bin -> (
      let mesh_executable = executable_in ~env ~source_dir runtime_bin in
      let abs_env name =
        match env name with Some v -> Launch_text.is_abs v | None -> false
      in
      try
        let source agent =
          match
            List.find_opt
              (fun row -> member "agent" row = Some (J.String agent))
              (list (get "sources" hooks))
          with
          | Some row -> row
          | None -> raise (Bad ("no source " ^ agent))
        in
        let entries agent consumer =
          let row = source agent in
          let subscribed =
            match member consumer (get "subscriptions" row) with
            | Some l -> list l
            | None -> []
          in
          List.map
            (fun event ->
              match
                List.find_opt
                  (fun e -> member "event" e = Some event)
                  (list (get "events" row))
              with
              | Some e -> (str event, str (get "native" e))
              | None -> raise (Bad "unknown subscribed event"))
            subscribed
        in
        let labelled agent =
          let row = source agent in
          List.map
            (fun (event, native) ->
              match
                List.find_opt
                  (fun e -> member "event" e = Some (J.String event))
                  (list (get "events" row))
              with
              | Some e -> (native, Option.map str (member "label" e))
              | None -> raise (Bad "unknown subscribed event"))
            (entries agent "state")
        in
        let timeout agent = get "value" (get "timeout" (source agent)) in
        let project =
          match
            List.find_opt
              (fun c -> member "name" c = Some (J.String "project_context"))
              (list (get "consumers" hooks))
          with
          | Some c -> c
          | None -> raise (Bad "no project_context consumer")
        in
        let switch_off =
          let normalize value =
            Mesh_agent_codex_argv.python_lower (Launch_text.strip value)
          in
          not (enabled ~normalize
                 (str (get "switch" project)))
        in
        let reader = mesh_executable (str (get "program" project)) in
        let project_hooks agent =
          if switch_off then []
          else
            let name = Launch_agent.Agent.to_string agent in
            let inject = get "inject" (source name) in
            List.map
              (fun (event, native) ->
                {
                  event = native;
                  argv =
                    (reader :: List.map str (list (get "args" project)))
                    @ [ str (get event inject) ];
                })
              (entries name "project_context")
        in
        let board = mesh_executable "mesh-board-mcp"
        and work = mesh_executable "work-mcp" in
        Ok
          {
            (* the checkout's bin/mesh-event, else the opam switch's native one:
               a source checkout need not carry bin/mesh-event *)
            event_helper = mesh_executable "mesh-event";
            claude_tui =
              (match env "MESH_CLAUDE_TUI" with
              | Some "default" -> "default"
              | _ -> "fullscreen");
            claude_state_events = List.map snd (entries "claude" "state");
            claude_timeout = timeout "claude";
            codex_timeout =
              (match timeout "codex" with
              | J.Int i -> string_of_int i
              | J.Float f -> J.float_repr f
              | _ -> raise (Bad "timeout"));
            reader = (if switch_off then None else Some reader);
            project_hooks =
              List.map (fun a -> (a, project_hooks a)) Launch_agent.Agent.all;
            board;
            notes_enabled = env "MESH_NOTES_ADAPTER" = Some "1";
            work;
            codex_env_vars =
              ([ "MESH_SESSION_TOKEN"; "MESH_PORT"; "MESH_RUNNER_DEMO_CAP" ]
              @ (if abs_env "MESH_MCP_TRACE_JOURNAL" then
                   [ "MESH_MCP_TRACE_JOURNAL" ]
                 else [])
              @
              if abs_env "MESH_MCP_TRACE_PLUGIN" then
                [ "MESH_MCP_TRACE_PLUGIN" ]
              else []);
            work_env_vars =
              ([ "MESH_SESSION"; "WL_HOME" ]
              @
              if abs_env "MESH_MCP_TRACE_JOURNAL" then
                [ "MESH_MCP_TRACE_JOURNAL" ]
              else []);
            state_hooks =
              List.map
                (fun a -> (a, labelled (Launch_agent.Agent.to_string a)))
                Launch_agent.Agent.all;
            timeouts =
              List.map
                (fun a ->
                  ( a,
                    match
                      member "timeout" (source (Launch_agent.Agent.to_string a))
                    with
                    | None | Some J.Null -> None
                    | Some t -> member "value" t ))
                Launch_agent.Agent.all;
          }
      with
      | Bad what -> Error (Bad_hook_table what)
      | Unresolved what -> Error (Switch_unresolved what))

let load ~env ~source_dir ~hooks =
  load_with_switch ~enabled:(Mesh_environment.project_hooks_enabled ~getenv:env) ~env ~source_dir ~hooks

let load_from_process ~source_dir ~hooks =
  load_with_switch ~enabled:(Mesh_environment.project_hooks_enabled ?getenv:None)
    ~env:Mesh_environment.launch_source ~source_dir ~hooks

let event_helper t = t.event_helper
let claude_tui t = t.claude_tui
let board t = t.board
let work t = t.work

let state_hooks t agent =
  try List.assoc agent t.state_hooks with Not_found -> []

let timeout t agent = try List.assoc agent t.timeouts with Not_found -> None
let claude_state_events t = t.claude_state_events
let claude_timeout t = t.claude_timeout
let codex_timeout t = t.codex_timeout

(* Executability is checked at each call, as agentmcp.py checks it at each
   build: a helper installed after [load] is used from the next command on. *)
let project_hooks t agent =
  match t.reader with
  | Some reader when is_executable reader -> (
      try List.assoc agent t.project_hooks with Not_found -> [])
  | Some _ | None -> []

let notes_enabled t = t.notes_enabled

let servers t agent =
  if not (is_executable t.board) then []
  else
    let board = t.board in
    {
      name = "mesh-board";
      command = board;
      args = [];
      env = [];
      env_names = t.codex_env_vars;
    }
    ::
    ((if notes_enabled t then
        [ { name = "mesh-notes"; command = board;
            args = [ "--notes" ]; env = []; env_names = t.codex_env_vars } ]
      else [])
    @ if is_executable t.work then
       let work = t.work in
       [
         {
           name = "mesh-work";
           command = work;
           args = [];
           env = [ ("WL_AGENT", Launch_agent.Agent.to_string agent) ];
           env_names = t.work_env_vars;
         };
       ]
     else [])
