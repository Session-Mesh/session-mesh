(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = {
  spawn : executable:string -> string list -> (unit, [ `Not_started ]) result;
  getenv : string -> string option;
  dir : Upload_store.dir;
  now : unit -> float;
  log : string -> unit;
}

let upload_max = 200 * 1024 * 1024

(* aiohttp's client_max_size, which request.json() reads under *)
let body_max = 1024 * 1024

(* ------------------------------------------------------------ the query *)

(* yarl's unquoting of a query part: '+' a space, %XX decoded where both
   digits are hexadecimal (kept as written otherwise), then the bytes read
   as UTF-8 with U+FFFD for each invalid sequence *)
let unquote_qs text =
  let hex c =
    match c with
    | '0' .. '9' -> Some (Char.code c - 48)
    | 'a' .. 'f' -> Some (Char.code c - 87)
    | 'A' .. 'F' -> Some (Char.code c - 55)
    | _ -> None
  in
  let b = Buffer.create (String.length text) in
  let n = String.length text in
  let rec go i =
    if i < n then
      match text.[i] with
      | '+' ->
          Buffer.add_char b ' ';
          go (i + 1)
      | '%' when i + 2 < n -> (
          match (hex text.[i + 1], hex text.[i + 2]) with
          | Some h, Some l ->
              Buffer.add_char b (Char.chr ((h * 16) + l));
              go (i + 3)
          | _ ->
              Buffer.add_char b '%';
              go (i + 1))
      | c ->
          Buffer.add_char b c;
          go (i + 1)
  in
  go 0;
  Py_unicode.utf_8 (Py_unicode.code_points (Buffer.contents b))

let query_value query key =
  match query with
  | None -> None
  | Some query ->
      String.split_on_char '&' query
      |> List.filter (( <> ) "")
      |> List.find_map (fun part ->
          let k, v =
            match String.index_opt part '=' with
            | Some i ->
                ( String.sub part 0 i,
                  String.sub part (i + 1) (String.length part - i - 1) )
            | None -> (part, "")
          in
          if unquote_qs k = key then Some (unquote_qs v) else None)

(* ------------------------------------------------------------ replies *)

let json_ok json =
  Json_api.respond
    (Json_api.json_response 200 (Mesh_project_reads.Pyjson.dumps_default json))

let refuse (ctx : Route_handler.context) e =
  Json_api.respond (Json_api.error ~request:ctx.request e)

let declared_length (request : Http.Request.t) =
  match Http.Header.get (Http.Request.headers request) "content-length" with
  | Some v -> int_of_string_opt (String.trim v)
  | None -> None

(* ------------------------------------------------------------ /api/upload *)

let local_day now =
  let tm = Unix.localtime now in
  Printf.sprintf "%04d-%02d-%02d" (tm.Unix.tm_year + 1900) (tm.Unix.tm_mon + 1)
    tm.Unix.tm_mday

let upload t (proof : Auth.owner Auth.request) (ctx : Route_handler.context) =
  let query = Request_target.query (Request_view.target (Auth.view proof)) in
  let filename =
    match query_value query "name" with Some "" | None -> "file" | Some n -> n
  in
  match declared_length ctx.request with
  | Some n when n > upload_max ->
      refuse ctx (Json_api.Entity_too_large { max_size = upload_max })
  | Some _ | None -> (
      match Json_api.read_body ~cap:upload_max ctx.body with
      | Error `Unreadable -> Json_api.unreadable
      | Ok body when Json_api.over ~cap:upload_max body ->
          refuse ctx (Json_api.Entity_too_large { max_size = upload_max })
      | Ok { bytes = ""; _ } -> refuse ctx (Json_api.Bad_request "Empty file")
      | Ok { bytes; _ } ->
          let name = Upload_store.sanitize filename in
          let now = t.now () in
          let path =
            Eio_unix.run_in_systhread ~label:"upload" (fun () ->
                Upload_store.store t.dir ~day:(local_day now) ~now:(t.now ())
                  ~log:t.log name bytes)
          in
          json_ok (`Assoc [ ("path", `String path) ]))

(* ------------------------------------------------------------ /api/external-open *)

let external_open t (_ : Auth.owner Auth.request) (ctx : Route_handler.context)
    =
  match Json_api.read_body ~cap:body_max ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body when Json_api.over ~cap:body_max body ->
      refuse ctx (Json_api.Entity_too_large { max_size = body_max })
  | Ok body -> (
      match
        Mesh_jsonl_value.decode
          {
            Mesh_jsonl_value.max_bytes = body_max + 1;
            max_depth = 128;
            invalid_utf8 = Reject;
          }
          body.bytes
      with
      | Error _ -> refuse ctx (Json_api.Bad_request "Invalid JSON body")
      | Ok json -> (
          match External_url.of_json (Some json) with
          | None ->
              refuse ctx (Json_api.Bad_request "Absolute http(s) URL expected")
          | Some url -> (
              let path = t.getenv "PATH" in
              match External_url.opener ~path url with
              | None ->
                  refuse ctx
                    (Json_api.Service_unavailable "No system browser available")
              | Some (executable, argv) -> (
                  match t.spawn ~executable argv with
                  | Ok () -> json_ok (`Assoc [ ("ok", `Bool true) ])
                  | Error `Not_started ->
                      refuse ctx
                        (Json_api.Service_unavailable
                           "Could not launch the system browser")))))

(* ------------------------------------------------------------ wiring *)

let spawner ~sw ~mgr ~executable argv =
  match
    Eio.Switch.run @@ fun fds ->
    let null =
      Eio_unix.Fd.of_unix ~sw:fds ~close_unix:true
        (Unix.openfile "/dev/null" [ Unix.O_RDWR; Unix.O_CLOEXEC ] 0)
    in
    let stdin = Eio_unix.Fd.of_unix ~sw:fds ~close_unix:false Unix.stdin in
    Eio_unix.Process.spawn_unix ~sw mgr ~env:(Mesh_environment.snapshot ())
      ~fds:[ (0, stdin, `Blocking); (1, null, `Blocking); (2, null, `Blocking) ]
      ~executable argv
  with
  | process ->
      Eio.Fiber.fork_daemon ~sw (fun () ->
          ignore (Eio.Process.await process : Eio.Process.exit_status);
          `Stop_daemon);
      Ok ()
  | exception (Eio.Io _ | Unix.Unix_error _) -> Error `Not_started

let create ~sw ~mgr ~getenv ~cache_dir ~now ~log =
  {
    spawn = (fun ~executable argv -> spawner ~sw ~mgr ~executable argv);
    getenv;
    dir = Upload_store.dir ~cache_dir;
    now;
    log;
  }

let routes t =
  Route_handler.
    [
      Native (Route_registry.post_api_upload, upload t);
      Native (Route_registry.post_api_external_open, external_open t);
    ]
