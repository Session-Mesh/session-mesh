(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t
type body = { bytes : string; ended : bool }

let read_body ~cap source =
  let limit = cap + 1 in
  let out = Buffer.create (min limit 16384) in
  let piece = Cstruct.create 16384 in
  let rec loop () =
    if Buffer.length out >= limit then
      Ok { bytes = Buffer.contents out; ended = false }
    else
      match Ws_http.Body.read_piece source piece with
      | Ok 0 -> Ok { bytes = Buffer.contents out; ended = true }
      | Ok n ->
          let keep = min n (limit - Buffer.length out) in
          Buffer.add_string out (Cstruct.to_string ~off:0 ~len:keep piece);
          loop ()
      | Error (`Too_large | `Malformed | `Incomplete) -> Error `Unreadable
  in
  loop ()

(* Ws_http answers 400 (malformed) or ends the connection (incomplete) after
   a failed read, whatever the handler returned. *)
let unreadable = Ws_http.respond ~status:`Bad_request ""
let over ~cap body = String.length body.bytes > cap

let decode_object ~max_bytes text =
  match
    Mesh_jsonl_value.decode
      { Mesh_jsonl_value.max_bytes; max_depth = 128; invalid_utf8 = Reject }
      text
  with
  | Ok (`Assoc fields) -> Ok fields
  | Ok _ | Error _ -> Error `Invalid

type reply = {
  status : int;
  content_type : string;
  cache_control : string option;
  body : string;
}

let text status body =
  {
    status;
    content_type = "text/plain; charset=utf-8";
    cache_control = None;
    body;
  }

let json_response ?cache_control status body =
  {
    status;
    content_type = "application/json; charset=utf-8";
    cache_control;
    body;
  }

let json_bytes ?cache_control status body =
  { status; content_type = "application/json"; cache_control; body }

type error =
  | Bad_request of string
  | Unauthorized
  | Unsupported_media_type of string
  | Entity_too_large of { max_size : int }
  | Service_unavailable of string
  | Internal_server_error

(* aiohttp's handle_error: HTTPStatus.INTERNAL_SERVER_ERROR's phrase and
   description; it forces the connection closed. *)
let internal_title = "500 Internal Server Error"
let internal_message = "Server got itself in trouble"

let accepts_html request =
  match Http.Header.get (Http.Request.headers request) "accept" with
  | None -> false
  | Some accept ->
      let rec has i =
        i + 9 <= String.length accept
        && (String.sub accept i 9 = "text/html" || has (i + 1))
      in
      has 0

let error ~request = function
  | Bad_request message -> text 400 message
  | Unauthorized -> text 401 "401: Unauthorized"
  | Unsupported_media_type message -> text 415 message
  | Entity_too_large { max_size } ->
      text 413
        (Printf.sprintf "Maximum request body size %d exceeded." max_size)
  | Service_unavailable message -> text 503 message
  | Internal_server_error ->
      if accepts_html request then
        {
          status = 500;
          content_type = "text/html; charset=utf-8";
          cache_control = None;
          body =
            Printf.sprintf
              "<html><head><title>%s</title></head><body>\n\
               <h1>%s</h1>\n\
               %s\n\
               </body></html>\n"
              internal_title internal_title internal_message;
        }
      else text 500 (internal_title ^ "\n\n" ^ internal_message)

let fields reply =
  ("Content-Type", reply.content_type)
  ::
  (match reply.cache_control with
  | Some v -> [ ("Cache-Control", v) ]
  | None -> [])
  @ if reply.status = 500 then [ ("Connection", "close") ] else []

let respond ?(extra = []) reply =
  Ws_http.respond
    ~headers:(Http.Header.of_list (fields reply @ extra))
    ~status:(Http.Status.of_int reply.status)
    reply.body

let write_reply ~request output reply =
  let keep_alive = Http.Request.is_keep_alive request && reply.status <> 500 in
  let head =
    Printf.sprintf "HTTP/1.1 %d %s\r\n" reply.status
      (Http.Status.reason_phrase_of_code reply.status)
    ^ String.concat ""
        (List.map
           (fun (n, v) -> n ^ ": " ^ v ^ "\r\n")
           (List.filter (fun (n, _) -> n <> "Connection") (fields reply)
           @ [
               ("Content-Length", string_of_int (String.length reply.body));
               ("Connection", if keep_alive then "keep-alive" else "close");
             ]))
    ^ "\r\n"
  in
  Eio.Buf_write.string output head;
  Eio.Buf_write.string output reply.body;
  Eio.Buf_write.flush output;
  if keep_alive then `Reusable else `Close

let respond_watching ~request body handler =
  if not body.ended then respond (handler ~disconnected:None)
  else
    `Stream
      (fun input output ->
        let closed = ref false in
        let reply =
          match
            Eio.Fiber.first
              (fun () -> handler ~disconnected:(Some (fun () -> !closed)))
              (fun () ->
                (* the next request's bytes (pipelining) are not an end: they
                   stay buffered for the server's loop *)
                (match Eio.Buf_read.ensure input 1 with
                | () -> ()
                | exception (End_of_file | Eio.Io _) -> closed := true);
                Eio.Fiber.await_cancel ())
          with
          | reply -> reply
          | exception (Eio.Cancel.Cancelled _ as cancelled) -> raise cancelled
          | exception exn ->
              (* nothing written yet: aiohttp's 500 (handle_error), as
                 Route_handler.run answers outside a stream *)
              prerr_endline ("mesh-web: native route: " ^ Printexc.to_string exn);
              error ~request Internal_server_error
        in
        match write_reply ~request output reply with
        | ending -> ending
        | exception Eio.Io _ -> `Close)
