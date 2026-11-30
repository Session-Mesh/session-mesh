(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


open G7b_error

type json = Yojson.Safe.t

module type ENV = sig
  include G7b_host.HOST

  val wall : unit -> float
  val sleep : float -> unit G7b_error.r
  val sessions : unit -> json G7b_error.r
  val home : unit -> string
  val is_dir : string -> bool
  val allows_cwd : string -> bool
  val is_home_directory : string -> bool
  val resume_argv : json -> string list G7b_error.r
  val opencode_command : string -> cwd:string -> (string * string option) G7b_error.r
  val pi_runtime : unit -> json G7b_error.r
  val prepare_vibe : string -> cwd:string -> G7b_launch.vibe G7b_error.r
  val terminate : json -> [ `Sent | `Gone ] G7b_error.r
  val read_stat : json -> json G7b_error.r
  val new_session : extra:G7b_session.extra -> G7b_launch.start -> string G7b_error.r
  val save_pending : json -> unit G7b_error.r
  val log : string -> unit
end

module Dead = struct
  type t = { pid : json }
end

(* A dict keyed by Python ints: equal keys found with Python's [==], a key
   set again keeps its place. *)
type 'a table = (json * 'a) list ref

let find (t : 'a table) k = List.find_map (fun (k', v) -> if G7b_py.eq k k' then Some v else None) !t
let mem t k = Option.is_some (find t k)

let set (t : 'a table) k v =
  if mem t k then t := List.map (fun (k', v') -> if G7b_py.eq k k' then (k', v) else (k', v')) !t else t := !t @ [ (k, v) ]

let pop (t : 'a table) k =
  let found = find t k in
  t := List.filter (fun (k', _) -> not (G7b_py.eq k k')) !t;
  found

type state = { pending : json table; resuming : unit table; finished : string table }

let create () = { pending = ref []; resuming = ref []; finished = ref [] }
let pending_json s = `Assoc (List.map (fun (k, v) -> (G7b_py.to_str k, v)) !(s.pending))
let done_json s = `Assoc (List.map (fun (k, v) -> (G7b_py.to_str k, `String v)) !(s.finished))

let load_pending s read =
  let* text = read () in
  match text with
  | None -> Ok ()
  | Some text -> (
      match Mesh_jsonl_value.decode { Mesh_jsonl_value.default_limits with max_bytes = max_int } text with
      | Error _ -> Ok ()
      | Ok (`Assoc l) -> (
          let keys = List.map (fun (k, v) -> Option.map (fun k -> (k, v)) (G7b_pystr.int_of_string k)) l in
          match List.for_all Option.is_some keys with
          | false -> Ok ()
          | true ->
              List.iter (function Some (k, v) -> set s.pending k v | None -> ()) keys;
              Ok ())
      | Ok (`Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _) ->
          Error (Crash "AttributeError: object has no attribute 'items'"))

let idle_observable = [ "claude"; "codex"; "opencode" ]
let codex_quiet = 90.

type streak = int table

let new_streak () = ref []
let streak_of_list l : streak = ref l
let streak_json (s : streak) = `Assoc (List.map (fun (k, v) -> (G7b_py.to_str k, `Int v)) !s)
let mark_resuming s pid = set s.resuming pid ()
let save s write = write (pending_json s)

let gemini_in_home_agent_kept = G7b_launch.gemini_in_home ^ " The agent was not stopped."

let copilot_conversation_unknown =
  "The conversation of a Copilot running outside the mesh cannot be known (no hook reports it, and a /new or \
   /resume may have changed it since it started): the agent was not stopped"

let repr_of = function
  | Crash s | Os_error s -> s
  | Accounts_unavailable { message; _ } -> Printf.sprintf "AccountsUnavailable(%s)" (G7b_pystr.repr_string message)
  | Whole_session_only r -> Printf.sprintf "WholeSessionOnly(%s)" (G7b_pystr.repr_string r)
  | e -> message e

module Make (E : ENV) = struct
  let in_ l v = List.exists (fun x -> G7b_py.eq v (`String x)) l

  (* [v in frozenset(l)]: an unhashable value is a [TypeError]. *)
  let in_set l v =
    match v with
    | `List _ | `Assoc _ -> raise (G7b_py.Crash "TypeError: unhashable type")
    | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ -> in_ l v

  (* [PENDING.get(pid)] / [PENDING.pop(pid, None)] read as [None] when the
     stored request is a JSON [null] (a loaded file may hold one). *)
  let not_none = function Some `Null | None -> None | Some v -> Some v

  let looks_idle agent =
    guard @@ fun () ->
    let typ = G7b_py.item agent "type" in
    if not (in_set idle_observable typ) then Ok false
    else
      let status = G7b_py.get_or_null agent "status" in
      if G7b_py.eq typ (`String "claude") then Ok (in_ [ "idle"; "waiting" ] status)
      else if G7b_py.eq typ (`String "opencode") && not (G7b_py.eq status (`String "idle")) then Ok false
      else
        let updated = G7b_py.get_or_null agent "updated" in
        if not (G7b_py.truthy updated) then Ok false
        else
          let n =
            match updated with
            | `Int i -> float_of_int i
            | `Intlit s -> float_of_string s
            | `Float f -> f
            | `Bool true -> 1.
            | `Bool false | `Null | `String _ | `List _ | `Assoc _ -> raise (G7b_py.Crash "TypeError: unsupported operand")
          in
          Ok (E.wall () -. n > codex_quiet)

  let wait_dead pid =
    let stop = E.wall () +. 10. in
    let rec loop () =
      if not (E.wall () < stop) then Ok None
      else
        let* stat = E.read_stat pid in
        let* gone =
          guard (fun () ->
              Ok
                (stat = `Null
                ||
                match stat with
                | `List (_ :: state :: _) -> G7b_py.eq state (`String "Z")
                | `List _ -> raise (G7b_py.Crash "IndexError: tuple index out of range")
                | _ -> raise (G7b_py.Crash "TypeError: not subscriptable")))
        in
        if gone then Ok (Some { Dead.pid })
        else
          let* () = E.sleep 0.2 in
          loop ()
    in
    loop ()

  let relaunch (_ : Dead.t) ~cwd ~command ~kind ~pi_runtime ~vibe ~opencode =
    let start =
      {
        (G7b_launch.start ~base:(Printf.sprintf "%s-%s" (G7b_pystr.path_name cwd) kind) ~cwd) with
        command = Some command;
        agent = Some kind;
        known_agent = Some kind;
        vibe;
      }
    in
    E.new_session ~extra:{ G7b_session.no_extra with pi_runtime; opencode } start

  let stop_and_relaunch agent ~cwd ~command ~kind ~pi_runtime ~vibe ~opencode =
    let* _ = E.host (G7b_host.op "list" []) in
    let* pid = guard (fun () -> Ok (G7b_py.item agent "pid")) in
    let* (`Sent | `Gone) = E.terminate pid in
    let* dead = wait_dead pid in
    match dead with
    | None -> Error (conflict "The process did not stop; nothing was restarted")
    | Some dead -> (
        match relaunch dead ~cwd ~command ~kind ~pi_runtime ~vibe ~opencode with
        | Ok name -> Ok name
        | Error Cancelled -> Error Cancelled
        | Error e ->
            let reason = match e with Http h -> text_of h | e -> repr_of e in
            Error
              (unavailable
                 (Printf.sprintf "The agent is stopped but the restart failed (%s); restart it by hand: cd %s && %s"
                    reason (G7b_py.shlex_quote cwd) command)))

  let resume_target state target =
    let* agent = guard (fun () -> Ok (G7b_py.item target "agent")) in
    if not (G7b_py.truthy agent) then Error (bad_request "No recognized agent in this session")
    else
      let* cwd =
        guard (fun () ->
            match G7b_py.item target "cwd" with
            | `String c when c <> "" -> Ok c
            | c when not (G7b_py.truthy c) -> Ok (E.home ())
            | _ -> raise (G7b_py.Crash "TypeError: cwd"))
      in
      let* argv = E.resume_argv agent in
      let command = G7b_py.shlex_join argv in
      if not (E.is_dir cwd) then Error (conflict (Printf.sprintf "Folder not found (%s): the agent was not stopped" cwd))
      else if not (E.allows_cwd cwd) then Error (forbidden G7b_launch.outside_workspace_roots)
      else
      let* typ = guard (fun () -> Ok (G7b_py.item agent "type")) in
      if G7b_py.eq typ (`String "gemini") && E.is_home_directory cwd then
        Error (bad_request gemini_in_home_agent_kept)
      else if
        G7b_py.eq typ (`String "copilot")
        && not (G7b_py.eq (G7b_py.get_or_null agent "identity_source") (`String "copilot_hooks"))
      then Error (conflict copilot_conversation_unknown)
      else
        let* kind = match typ with `String k -> Ok k | _ -> Error (Crash "TypeError: agent type") in
        let* opencode =
          if kind = "opencode" then Result.map Option.some (E.opencode_command command ~cwd) else Ok None
        in
        let* pid = guard (fun () -> Ok (G7b_py.item agent "pid")) in
        if mem state.resuming pid then Error (conflict "A restart is already in progress for this agent")
        else (
          set state.resuming pid ();
          Fun.protect
            ~finally:(fun () -> ignore (pop state.resuming pid))
            (fun () ->
              let* pi_runtime = if kind = "pi" then Result.map Option.some (E.pi_runtime ()) else Ok None in
              let* vibe = if kind = "vibe" then Result.map Option.some (E.prepare_vibe command ~cwd) else Ok None in
              stop_and_relaunch agent ~cwd ~command ~kind ~pi_runtime ~vibe ~opencode))

  let find_target data pid =
    guard @@ fun () ->
    Ok
      (List.find_opt
         (fun t -> G7b_py.eq (G7b_py.item t "pid") pid)
         (G7b_py.list_items (G7b_py.item data "external")))

  let reply l = Ok (G7b_body.json (`Assoc l))

  let adopt state ~body =
    let* body = G7b_body.json_object body in
    let pid = G7b_py.get_or_null body "pid" and mode = G7b_py.get_or_null body "mode" in
    match pid with
    | `Bool _ | `Null | `Float _ | `String _ | `List _ | `Assoc _ -> Error (bad_request "Integer pid expected")
    | `Int _ | `Intlit _ -> (
        let* data = E.sessions () in
        let* target = find_target data pid in
        match target with
        | None -> Error (http Not_found ~text:"Session not found")
        | Some target ->
            if G7b_py.eq mode (`String "resume") then
              let* name = resume_target state target in
              let* () = match not_none (pop state.pending pid) with Some _ -> save state E.save_pending | None -> Ok () in
              reply [ ("id", `String name) ]
            else if G7b_py.eq mode (`String "when-idle") then
              let* agent = guard (fun () -> Ok (G7b_py.item target "agent")) in
              if not (G7b_py.truthy agent) then Error (bad_request "No recognized agent in this session")
              else
                let* typ = guard (fun () -> Ok (G7b_py.item agent "type")) in
                if G7b_py.eq typ (`String "pi") then
                  Error (bad_request "Pi does not report a reliable idle state; manual restart only")
                else
                  let* observable = guard (fun () -> Ok (in_set idle_observable typ)) in
                  if not observable then
                    Error (bad_request "This agent does not report a reliable idle state; manual restart only")
                  else
                  let since = E.wall () in
                  let* agent_pid = guard (fun () -> Ok (G7b_py.item agent "pid")) in
                  set state.pending pid (`Assoc [ ("since", `Float since); ("agent_pid", agent_pid) ]);
                  let* () = save state E.save_pending in
                  reply [ ("pending", `Bool true) ]
            else if G7b_py.eq mode (`String "cancel") then (
              ignore (pop state.pending pid);
              let* () = save state E.save_pending in
              reply [ ("pending", `Bool false) ])
            else Error (bad_request "Unknown mode"))

  let drop state (streak : streak) pid =
    ignore (pop state.pending pid);
    ignore (pop streak pid)

  let watch_one state (streak : streak) pid data =
    match not_none (find state.pending pid) with
    | None -> Ok ()
    | Some wanted -> (
        let* target = find_target data pid in
        let* agent = guard (fun () -> Ok (match target with Some t -> G7b_py.item t "agent" | None -> `Null)) in
        let* changed =
          guard (fun () ->
              Ok
                ((not (G7b_py.truthy agent))
                || (not (G7b_py.eq (G7b_py.item agent "pid") (G7b_py.item wanted "agent_pid")))
                || not (in_set idle_observable (G7b_py.item agent "type"))))
        in
        if changed then (
          drop state streak pid;
          save state E.save_pending)
        else
          let* idle = looks_idle agent in
          let count = if idle then Option.value ~default:0 (find streak pid) + 1 else 0 in
          set streak pid count;
          if count < 2 then Ok ()
          else
            let target = Option.get target in
            match resume_target state target with
            | Ok name ->
                set state.finished pid name;
                E.log (Printf.sprintf "watcher: resumed %s -> %s" (G7b_py.to_str pid) name);
                drop state streak pid;
                save state E.save_pending
            | Error (Http h as e) ->
                E.log (Printf.sprintf "watcher: resume %s failed: %s" (G7b_py.to_str pid) (text_of h));
                ignore (pop streak pid);
                let text = text_of h in
                let contains sub =
                  let n = String.length sub in
                  let rec go i = i + n <= String.length text && (String.sub text i n = sub || go (i + 1)) in
                  go 0
                in
                let transient = is_service_unavailable e || contains "already in progress" in
                if not transient then (
                  ignore (pop state.pending pid);
                  save state E.save_pending)
                else Ok ()
            | Error e -> Error e)

  let watch_round state streak =
    let* () = E.sleep 5. in
    if !(state.pending) = [] then Ok ()
    else
      match E.sessions () with
      | Error Cancelled -> Error Cancelled
      | Error e ->
          E.log ("watcher: " ^ message e);
          Ok ()
      | Ok data ->
          let rec each = function
            | [] -> Ok ()
            | pid :: rest -> (
                match watch_one state streak pid data with
                | Ok () -> each rest
                | Error Cancelled -> Error Cancelled
                | Error e -> (
                    drop state streak pid;
                    E.log (Printf.sprintf "watcher: %s dropped after an error: %s" (G7b_py.to_str pid) (repr_of e));
                    match save state E.save_pending with
                    | Ok () | Error (Os_error _) -> each rest
                    | Error e -> Error e))
          in
          each (List.map fst !(state.pending))
end
