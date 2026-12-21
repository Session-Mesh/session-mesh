(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module W = Mesh_worklog

type t = { cwd : string; session : W.Session.t option; problem : string option }

let session_name getenv = match Mesh_environment.read ?getenv Mesh_environment.mesh_session with Some "" | None -> None | Some v -> Some v

let first_set getenv pairs =
  List.find_map (fun (name, agent) -> Option.map (fun _ -> agent) (Mesh_environment.read ?getenv name)) pairs

(* The agent kind. An agent the Mesh starts gets WL_AGENT (read by the
   library) in the server entry, which wins when set; otherwise it is read from
   the markers the agents leave in their own environment. *)
let agent_kind getenv =
  if Mesh_environment.read ?getenv Mesh_environment.wl_agent <> None then None
  else
    match
      first_set getenv
        [
          (Mesh_environment.claude_code, "claude");
          (Mesh_environment.claude_entrypoint, "claude");
          (Mesh_environment.claude_session, "claude");
          (Mesh_environment.opencode_session, "opencode");
          (Mesh_environment.codex_thread, "codex");
        ]
    with
    | Some a -> Some a
    | None -> if session_name getenv <> None then Some "agent" else None

let real_cwd () = try Unix.realpath (Sys.getcwd ()) with Unix.Unix_error _ | Sys_error _ -> Sys.getcwd ()

(* A MESH_SESSION the library refuses is not replaced by another variable
   (WL_SESSION, CLAUDE_CODE_SESSION_ID, ...): the session is then unknown and
   nothing is linked or attributed to it. *)
let resolve_session getenv cwd =
  let attempt session =
    W.Session.resolve ?getenv ?agent:(agent_kind getenv) ?session ~cwd ()
  in
  let result =
    match session_name getenv with Some name -> attempt (Some name) | None -> attempt None
  in
  match result with Ok s -> (s, None) | Error (e : W.Err.t) -> (None, Some e.message)

let of_env ?getenv () =
  let cwd = real_cwd () in
  let session, problem = resolve_session getenv cwd in
  { cwd; session; problem }

(* A write made without the identity the environment asked for says so: the
   event carries no session and no agent, and nothing is linked. *)
let warn_if_unresolved t =
  Option.iter
    (fun why ->
      Work_repo.warn
        ("the session identity was not resolved (" ^ why
       ^ "): this write carries no session and no agent, and no session is linked"))
    t.problem

let current_value = lazy (of_env ())
let current () = Lazy.force current_value

let session_id t = Option.bind t.session (fun (s : W.Session.t) -> s.session)

let has_session_id t = session_id t <> None

(* The Mesh session token is never read by the server, and the library runs
   git with the whole environment: the variable is emptied once at start so
   no subprocess inherits it. *)
let scrub_environment () = Unix.putenv "MESH_SESSION_TOKEN" ""
