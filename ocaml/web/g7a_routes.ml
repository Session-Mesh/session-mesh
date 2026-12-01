(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Pyjson = Mesh_project_reads.Pyjson

type json = Yojson.Safe.t
type program_answer = Answered of { code : int; output : string } | No_answer

type backends = {
  same_origin : Request_view.t -> bool;
  update_notes : unit -> json option;
  update_image : string -> program_answer;
  flow_read : unit -> program_answer;
}

let respond = Json_api.respond
let get = Pyjson.get

(* _update_notes: the page's own origin, the exact query, then the notes *)
let update_notes_of backends owner (ctx : Route_handler.context) ~query_keys =
  let site =
    Option.value ~default:"same-origin"
      (Py_request.header_first ctx.request "sec-fetch-site")
  in
  let query = Py_request.query ctx.request in
  if
    (not (backends.same_origin (Auth.view owner)))
    || not (site = "same-origin" || site = "none")
  then Error (Py_request.bare_status 403)
  else if Py_request.query_keys query <> query_keys then
    Error (Py_request.bare_status 400)
  else
    let notes =
      match backends.update_notes () with
      | Some (`Assoc _ as reply) -> get reply "notes"
      | Some _ | None -> None
    in
    match notes with
    | Some (`Assoc _ as notes) -> (
        match get notes "body" with
        | Some (`String body) -> Ok (query, notes, body)
        | Some _ | None -> Error (Json_api.text 404 "no release notes"))
    | Some _ | None -> Error (Json_api.text 404 "no release notes")

let update_notes backends owner ctx =
  respond
  @@
  match update_notes_of backends owner ctx ~query_keys:[] with
  | Error reply -> reply
  | Ok (_, notes, _) -> Py_request.no_store_json notes

let raw ~status ~headers body =
  Ws_http.respond
    ~headers:(Http.Header.of_list headers)
    ~status:(Http.Status.of_int status)
    body

(* the statuses of the program that the route passes on *)
let passed = [ 400; 404; 413; 415; 429 ]

let update_image backends owner (ctx : Route_handler.context) =
  match update_notes_of backends owner ctx ~query_keys:[ "url" ] with
  | Error reply -> respond reply
  | Ok (query, _, notes_body) -> (
      let url = Option.get (Py_request.query_get query "url") in
      let input =
        Pyjson.dumps_default
          (`Assoc [ ("url", `String url); ("notes", `String notes_body) ])
      in
      let answer =
        match backends.update_image input with
        | No_answer -> Error 502
        | Answered { output; code = _ } -> (
            let head, rest =
              match String.index_opt output '\n' with
              | Some i ->
                  ( String.sub output 0 i,
                    String.sub output (i + 1) (String.length output - i - 1) )
              | None -> (output, "")
            in
            match Pyjson.decode ~max_bytes:(String.length head + 1) head with
            | Ok (`Assoc _ as answer) -> (
                match get answer "status" with
                | Some (`Int 200) | Some (`Float 200.) ->
                    Ok (get answer "type", rest)
                | Some (`Int s) when List.mem s passed -> Error s
                | Some _ | None -> Error 502)
            | Ok _ | Error _ -> Error 502)
      in
      match answer with
      | Error status ->
          raw ~status ~headers:[ ("Cache-Control", "no-store") ] ""
      | Ok (kind, body) -> (
          let content_type =
            match kind with
            | None | Some `Null -> Some "application/octet-stream"
            | Some (`String k) ->
                (* aiohttp refuses a charset in content_type: ValueError *)
                let rec has i =
                  i + 7 <= String.length k
                  && (String.sub k i 7 = "charset" || has (i + 1))
                in
                if has 0 then None else Some k
            | Some _ -> None
          in
          match content_type with
          | None ->
              respond
                (Json_api.error ~request:ctx.request
                   Json_api.Internal_server_error)
          | Some content_type ->
              raw ~status:200
                ~headers:
                  [
                    ("Content-Type", content_type);
                    ("Cache-Control", "private, max-age=86400");
                    ("X-Content-Type-Options", "nosniff");
                    ("Content-Security-Policy", "default-src 'none'; sandbox");
                    ("Cross-Origin-Resource-Policy", "same-origin");
                  ]
                body))

let flow_events backends _owner (ctx : Route_handler.context) =
  respond
  @@
  if not (Py_request.query_empty (Py_request.query ctx.request)) then
    Py_request.bare_status 400
  else
    match backends.flow_read () with
    | Answered { code = 0; output } ->
        Json_api.json_bytes ~cache_control:"no-store" 200 output
    | Answered _ | No_answer -> Json_api.text 503 "Flow journal unavailable"

let routes backends =
  Route_handler.
    [
      Native (Route_registry.get_api_flow_events, flow_events backends);
      Native (Route_registry.get_api_update_notes, update_notes backends);
      Native (Route_registry.get_api_update_image, update_image backends);
    ]

(* ---- the helper programs ---- *)

exception Too_long

let read_line ~limit flow =
  let buffer = Buffer.create 4096 and chunk = Cstruct.create 65536 in
  let rec loop () =
    match Eio.Flow.single_read flow chunk with
    | n -> (
        let data = Cstruct.to_string ~len:n chunk in
        match String.index_opt data '\n' with
        | Some i ->
            if Buffer.length buffer + i > limit then raise Too_long;
            Buffer.add_string buffer (String.sub data 0 (i + 1));
            Buffer.contents buffer
        | None ->
            if Buffer.length buffer + n > limit then raise Too_long;
            Buffer.add_string buffer data;
            loop ())
    | exception End_of_file -> Buffer.contents buffer
  in
  loop ()

let drain flow =
  let chunk = Cstruct.create 65536 in
  let rec loop () =
    match Eio.Flow.single_read flow chunk with
    | _ -> loop ()
    | exception (End_of_file | Eio.Io _) -> ()
  in
  loop ()

let code_of = function `Exited n -> n | `Signaled s -> -s

(* One run of a helper: [`Line limit] is asyncio's readline under that limit
   with the process's end ([_run_private_helper], in its own process group);
   [`All] is [communicate()]. *)
let run ~clock ~mgr ~env ~group ~timeout ~read command args input =
  Eio.Switch.run @@ fun sw ->
  let in_r, in_w = Eio_unix.pipe sw and out_r, out_w = Eio_unix.pipe sw in
  let null =
    Eio_unix.Fd.of_unix ~sw ~close_unix:true
      (Unix.openfile "/dev/null" [ Unix.O_WRONLY; Unix.O_CLOEXEC ] 0)
  in
  match (Eio_unix.Resource.fd_opt in_r, Eio_unix.Resource.fd_opt out_w) with
  | Some in_fd, Some out_fd -> (
      let spawned =
        try
          Ok
            (Eio_unix.Process.spawn_unix ~sw mgr
               ?pgid:(if group then Some 0 else None)
               ~env:(Eio.Process.Env.of_bindings env)
               ~fds:
                 [
                   (0, in_fd, `Blocking);
                   (1, out_fd, `Blocking);
                   (2, null, `Blocking);
                 ]
               ~executable:command (command :: args))
        with Eio.Io _ | Unix.Unix_error _ -> Error ()
      in
      Eio_unix.Fd.close in_fd;
      Eio_unix.Fd.close out_fd;
      match spawned with
      | Error () -> No_answer
      | Ok process ->
          let pid = Eio.Process.pid process in
          let reaped = ref false in
          let await () =
            let status = Eio.Process.await process in
            reaped := true;
            status
          in
          let finish () =
            (* killpg always, as _run_private_helper; the process alone only
               while it runs, as communicate()'s caller checks returncode: its
               pid may be another process's once reaped *)
            (try
               if group then Unix.kill (-pid) Sys.sigkill
               else if not !reaped then Unix.kill pid Sys.sigkill
             with Unix.Unix_error _ -> ());
            Eio.Cancel.protect (fun () ->
                ignore
                  (Eio.Time.with_timeout clock 5. (fun () ->
                       Ok (Eio.Process.await process))))
          in
          Fun.protect ~finally:finish (fun () ->
              Eio.Fiber.fork ~sw (fun () ->
                  (try Eio.Flow.copy_string input in_w with _ -> ());
                  try Eio.Flow.close in_w with _ -> ());
              match
                Eio.Time.with_timeout clock timeout (fun () ->
                    match read with
                    | `Line limit ->
                        let output = read_line ~limit out_r in
                        let status =
                          Eio.Fiber.first
                            (fun () ->
                              drain out_r;
                              Eio.Fiber.await_cancel ())
                            (fun () -> await ())
                        in
                        Ok (Answered { code = code_of status; output })
                    | `All ->
                        let output =
                          Eio.Buf_read.parse_exn ~max_size:max_int
                            Eio.Buf_read.take_all out_r
                        in
                        let status = await () in
                        Ok (Answered { code = code_of status; output }))
              with
              | exception Too_long -> No_answer
              | Ok answer -> answer
              | Error `Timeout -> No_answer))
  | _ -> No_answer

(* FLOW_SLOTS *)
let flow_slots = 4

(* _flow_run: one gate for the reads and the writes of the journal *)
let flow_gate = Eio.Semaphore.make flow_slots

let helper_command ~getenv ~install_dir program =
  let home =
    match getenv "HOME" with
    | Some h -> h
    | None -> (Unix.getpwuid (Unix.getuid ())).pw_dir
  in
  match
    Mesh_work_api.helper_command { Mesh_work_api.getenv; home; install_dir }
      program
  with
  | Ok found -> found
  | Error `Not_absolute -> None

let flow_run ~clock ~mgr ~getenv ~install_dir ~conf_dir op input =
  match helper_command ~getenv ~install_dir "mesh-history" with
  | None -> No_answer
  | Some _ when Eio.Semaphore.get_value flow_gate = 0 -> No_answer
  | Some history ->
      Eio.Semaphore.acquire flow_gate;
      Fun.protect ~finally:(fun () -> Eio.Semaphore.release flow_gate)
      @@ fun () ->
      run ~clock ~mgr
        ~env:
          [
            ("MESH_CONF_DIR", conf_dir);
            ("PATH", "/usr/bin:/bin");
            ("LANG", "C.UTF-8");
          ]
        ~group:true ~timeout:2.0 ~read:(`Line 2_000_000) history
        [ "--flow-" ^ op ] input

let flow_write ~clock ~mgr ~getenv ~install_dir ~conf_dir event =
  flow_run ~clock ~mgr ~getenv ~install_dir ~conf_dir "write" event

let real_backends ~clock ~mgr ~pty ~getenv ~install_dir ~conf_dir ~proxy_trust =
  let command = helper_command ~getenv ~install_dir in
  let flow_read () =
    flow_run ~clock ~mgr ~getenv ~install_dir ~conf_dir "read" ""
  in
  let update_image input =
    let env =
      Mesh_work_api.child_env ~getenv
      @ List.filter_map
          (fun k -> Option.map (fun v -> (k, v)) (getenv k))
          [ "MESH_CACHE_DIR"; "MESH_UPDATE_IMAGE_TEST_HOSTS" ]
    in
    match command "mesh-platform" with
    | None -> No_answer
    | Some platform ->
        run ~clock ~mgr ~env ~group:false ~timeout:40. ~read:`All platform
          [ "update-image" ] input
  in
  {
    same_origin = Origin.same_origin proxy_trust;
    update_notes =
      (fun () ->
        Host_request.exchange pty ~clock
          (`Assoc [ ("op", `String "update_notes") ]));
    update_image;
    flow_read;
  }
