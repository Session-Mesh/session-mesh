(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Work = Mesh_work_api
module Artifacts = Mesh_project_reads.Project_artifacts
module Issues = Mesh_project_reads.Project_issues
module Native = Mesh_project_reads.Project_native

type json = Yojson.Safe.t

type backends = {
  work : Work.caller -> body:string -> Work.outcome;
  project_host : json -> Host_request.outcome;
  artifacts :
    body:string -> disconnected:(unit -> bool) option -> Artifacts.http_reply;
  issues :
    body:string -> disconnected:(unit -> bool) option -> Issues.http_reply;
}

let reply_of_work (r : Work.reply) =
  {
    Json_api.status = r.status;
    content_type = r.content_type;
    cache_control = r.cache_control;
    body = r.body;
  }

(* [_require_owner_cookie]'s inputs, from what the admission proved: a
   bearer is never the owner's browser; a cookie is, unless an Authorization
   header came with it (even an empty one). *)
let caller owner (request : Http.Request.t) =
  let content_type_header =
    Http.Header.get (Http.Request.headers request) "content-type"
  in
  match Auth.owner_evidence owner with
  | Auth.Browser_session { authorization_header } ->
      Work.caller ~authorization_header ~owner_cookie:true ~content_type_header
  | Auth.Machine_bearer ->
      Work.caller ~authorization_header:true ~owner_cookie:false
        ~content_type_header

let work backends owner (ctx : Route_handler.context) =
  (* [api_work] reads one byte over the bound at most *)
  Json_api.read_body ~cap:Work.body_max ctx.body |> function
  | Error `Unreadable -> Json_api.unreadable
  | Ok body ->
      let reply =
        match backends.work (caller owner ctx.request) ~body:body.bytes with
        | Work.Reply r -> reply_of_work r
        | Work.Refused Work.Unauthorized ->
            Json_api.error ~request:ctx.request Json_api.Unauthorized
        | Work.Refused Work.Unsupported_media_type ->
            Json_api.error ~request:ctx.request
              (Json_api.Unsupported_media_type
                 "Content-Type must be application/json")
        | Work.Internal_error ->
            Json_api.error ~request:ctx.request Json_api.Internal_server_error
      in
      Json_api.respond reply

exception Not_text

let projects backends _owner (ctx : Route_handler.context) =
  Json_api.read_body ~cap:Work.Projects.body_max ctx.body |> function
  | Error `Unreadable -> Json_api.unreadable
  | Ok body ->
      let host request =
        match backends.project_host request with
        | Host_request.Reply reply -> Ok reply
        | Host_request.Refused text ->
            Error { Work.Projects.http_status = 400; text }
        | Host_request.Unreachable ->
            Error
              {
                Work.Projects.http_status = 503;
                text = Host_request.unreachable_text;
              }
        | Host_request.Refused_not_text -> raise Not_text
      in
      let reply =
        match Work.Projects.relay ~host ~body:body.bytes with
        | Work.Projects.Reply r | Work.Projects.Rejected r -> reply_of_work r
        | Work.Projects.Host_failed e -> Json_api.text e.http_status e.text
        | exception Not_text ->
            Json_api.error ~request:ctx.request Json_api.Internal_server_error
      in
      Json_api.respond reply

let artifacts backends _owner (ctx : Route_handler.context) =
  Json_api.read_body ~cap:Artifacts.request_bytes ctx.body |> function
  | Error `Unreadable -> Json_api.unreadable
  | Ok body ->
      Json_api.respond_watching ~request:ctx.request body (fun ~disconnected ->
          let (r : Artifacts.http_reply) =
            backends.artifacts ~body:body.bytes ~disconnected
          in
          {
            Json_api.status = r.status;
            content_type = r.content_type;
            cache_control = r.cache_control;
            body = r.body;
          })

(* [projectissues.handle] refuses more than 8192 bytes *)
let issues_bytes = 8192

let issues backends _owner (ctx : Route_handler.context) =
  Json_api.read_body ~cap:issues_bytes ctx.body |> function
  | Error `Unreadable -> Json_api.unreadable
  | Ok body ->
      Json_api.respond_watching ~request:ctx.request body (fun ~disconnected ->
          let (r : Issues.http_reply) =
            backends.issues ~body:body.bytes ~disconnected
          in
          {
            Json_api.status = r.status;
            content_type = r.content_type;
            cache_control = r.cache_control;
            body = r.body;
          })

let routes backends =
  Route_handler.
    [
      Native (Route_registry.post_api_projects_v1, projects backends);
      Native (Route_registry.post_api_work_v1, work backends);
      Native (Route_registry.post_api_projects_artifacts_v1, artifacts backends);
      Native (Route_registry.post_api_projects_issues_v1, issues backends);
    ]

let project_host host : Native.host =
 fun request ->
  match host request with
  | Host_request.Reply reply -> Ok reply
  | Host_request.Refused text -> Error { Native.http_status = 400; text }
  | Host_request.Unreachable ->
      Error { Native.http_status = 503; text = Host_request.unreachable_text }
  | Host_request.Refused_not_text -> raise Mesh_project_reads.Pyjson.Shape

let real_backends ~net ~clock ~mgr ~getenv ~install_dir ~pty_socket =
  let home =
    match getenv "HOME" with
    | Some h -> h
    | None -> (Unix.getpwuid (Unix.getuid ())).pw_dir
  in
  let relay = Work.create ~clock ~mgr { Work.getenv; home; install_dir } in
  let pty = Term_session.unix_pty ~net pty_socket in
  let project_host_request body = Host_request.request pty ~clock body in
  let host = project_host project_host_request in
  let cli = Mesh_project_reads.Cli_runner.process ~mgr in
  let artifacts = Artifacts.create ~host ~cli ~getenv ~clock () in
  let issues =
    Issues.create ~host ~cli ~getenv ~clock ~now:Unix.gettimeofday ()
  in
  {
    work = (fun caller ~body -> Work.relay relay caller ~body);
    project_host = project_host_request;
    artifacts =
      (fun ~body ~disconnected ->
        Artifacts.handle artifacts ~body ~disconnected);
    issues =
      (fun ~body ~disconnected -> Issues.handle issues ~body ~disconnected);
  }
