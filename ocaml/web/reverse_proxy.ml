(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let max_backend_head = 1024 * 1024
let piece = 64 * 1024
let upgrade_linger = 10.

(* No byte from the backend for this long ends the exchange: a stream or a
   tunnel cannot hold a connection forever. server.py's longest quiet
   stream, the Pi wake stream, writes a heartbeat every 15 s. *)
let backend_idle = 300.

(* ------------------------------------------------------------- request *)

let hop_by_hop =
  [
    "connection";
    "keep-alive";
    "proxy-connection";
    "te";
    "trailer";
    "transfer-encoding";
    "upgrade";
    "content-length";
  ]

let connection_tokens headers =
  Http.Header.get_multi headers "connection"
  |> List.concat_map (String.split_on_char ',')
  |> List.map (fun t -> String.lowercase_ascii (String.trim t))
  |> List.filter (( <> ) "")

type request_body = No_body | Length of string | Chunked of string

(* The head written to the backend. Built only by [backend_head], which
   applies the forwarded-field rule to the client's peer. *)
type backend_request = { head : string; body : request_body; upgrade : bool }

let target_ok target =
  target <> "" && String.for_all (fun c -> c > ' ' && c <> '\127') target

let backend_head ~(peer : Front_peer.t) (request : Http.Request.t) =
  let target = Http.Request.resource request in
  if not (target_ok target) then None
  else
    let headers = Http.Request.headers request in
    (* an upgrade as aiohttp reads one: an Upgrade field and the upgrade
       token in Connection. The names Connection lists are not removed: the
       backend must decide on the fields the front's admission read. *)
    let upgrade =
      Http.Header.mem headers "upgrade"
      && List.mem "upgrade" (connection_tokens headers)
    in
    let forwarded name =
      match peer with
      | Front_peer.Loopback -> false
      | Front_peer.Remote ->
          name = "x-forwarded-host" || name = "x-forwarded-proto"
    in
    let keep (name, _) =
      let name = String.lowercase_ascii name in
      (upgrade && name = "upgrade")
      || not (List.mem name hop_by_hop || forwarded name)
    in
    let body =
      match
        ( Http.Header.get_multi headers "transfer-encoding",
          Http.Header.get headers "content-length" )
      with
      | te :: _, _ -> Chunked te
      | [], Some n -> Length (String.trim n)
      | [], None -> No_body
    in
    let b = Buffer.create 1024 in
    Buffer.add_string b (Http.Method.to_string (Http.Request.meth request));
    Buffer.add_char b ' ';
    Buffer.add_string b target;
    Buffer.add_string b
      (match Http.Request.version request with
      | `HTTP_1_0 -> " HTTP/1.0\r\n"
      | `HTTP_1_1 | `Other _ -> " HTTP/1.1\r\n");
    let field name value =
      Buffer.add_string b name;
      Buffer.add_string b ": ";
      Buffer.add_string b value;
      Buffer.add_string b "\r\n"
    in
    List.iter
      (fun ((name, value) as h) -> if keep h then field name value)
      (Http.Header.to_list headers);
    (match body with
    | No_body -> ()
    | Length n -> field "Content-Length" n
    | Chunked te -> field "Transfer-Encoding" te);
    field "Connection" (if upgrade then "upgrade, close" else "close");
    Buffer.add_string b "\r\n";
    Some { head = Buffer.contents b; body; upgrade }

(* ------------------------------------------------------------ response *)

type framing = Empty | Fixed of int | Chunked_body | Until_close

type response_head = {
  status : int;
  reason : string;
  fields : (string * string) list;
}

exception Backend_failed

(* The backend's socket, read with an idle bound on each read. *)
module Timed_source = struct
  type t = { read : Cstruct.t -> int }

  let single_read t buf = t.read buf
  let read_methods = []
end

let timed_source ~clock socket : Eio.Flow.source_ty Eio.Resource.t =
  let read buf =
    match
      Eio.Time.with_timeout clock backend_idle (fun () ->
          Ok (Eio.Flow.single_read socket buf))
    with
    | Ok n -> n
    | Error `Timeout -> raise Backend_failed
  in
  Eio.Resource.T
    ({ Timed_source.read }, Eio.Flow.Pi.source (module Timed_source))

let line br =
  match Eio.Buf_read.line br with
  | l -> l
  | exception (End_of_file | Eio.Buf_read.Buffer_limit_exceeded) ->
      raise Backend_failed

let parse_status l =
  let n = String.length l in
  if n >= 12 && String.sub l 0 7 = "HTTP/1." && l.[8] = ' ' then
    match int_of_string_opt (String.sub l 9 3) with
    | Some status when status >= 100 && status <= 599 && (n = 12 || l.[12] = ' ')
      ->
        Some (status, if n > 13 then String.sub l 13 (n - 13) else "")
    | Some _ | None -> None
  else None

let rec read_fields br acc count =
  match line br with
  | "" -> List.rev acc
  | l -> (
      if count > 1000 then raise Backend_failed;
      match String.index_opt l ':' with
      | None | Some 0 -> raise Backend_failed
      | Some i ->
          let name = String.sub l 0 i in
          let value =
            String.trim (String.sub l (i + 1) (String.length l - i - 1))
          in
          read_fields br ((name, value) :: acc) (count + 1))

(* The final head: 1xx other than 101 skipped. *)
let rec read_head br =
  match parse_status (line br) with
  | None -> raise Backend_failed
  | Some (status, reason) ->
      let fields = read_fields br [] 0 in
      if status >= 100 && status < 200 && status <> 101 then read_head br
      else { status; reason; fields }

let field_values fields name =
  List.filter_map
    (fun (n, v) -> if String.lowercase_ascii n = name then Some v else None)
    fields

let response_framing ~meth head =
  if
    meth = `HEAD || head.status = 204 || head.status = 304
    || (head.status >= 100 && head.status < 200)
  then Empty
  else
    match
      ( field_values head.fields "transfer-encoding",
        field_values head.fields "content-length" )
    with
    | _ :: _, _ -> Chunked_body
    | [], n :: _ -> (
        match int_of_string_opt (String.trim n) with
        | Some n when n >= 0 -> if n = 0 then Empty else Fixed n
        | Some _ | None -> raise Backend_failed)
    | [], [] -> Until_close

(* ----------------------------------------------------------- transfer *)

let take_piece br limit =
  Eio.Buf_read.ensure br 1;
  let view = Eio.Buf_read.peek br in
  let n = min limit (min piece (Cstruct.length view)) in
  let s = Cstruct.to_string ~off:0 ~len:n view in
  Eio.Buf_read.consume br n;
  s

let send output s =
  Eio.Buf_write.string output s;
  Eio.Buf_write.flush output

let send_chunk output s =
  Eio.Buf_write.string output (Printf.sprintf "%x\r\n" (String.length s));
  Eio.Buf_write.string output s;
  Eio.Buf_write.string output "\r\n";
  Eio.Buf_write.flush output

(* [n] bytes of the backend's body to [emit]; the backend's end of input
   before them is its failure. *)
let rec copy_exact br n emit =
  if n > 0 then
    match take_piece br n with
    | s ->
        emit s;
        copy_exact br (n - String.length s) emit
    | exception End_of_file -> raise Backend_failed

let rec copy_chunked br emit =
  let size_line = line br in
  let size =
    let hex =
      match String.index_opt size_line ';' with
      | Some i -> String.sub size_line 0 i
      | None -> size_line
    in
    let hex = String.trim hex in
    if
      hex = ""
      || String.length hex > 15
      || not
           (String.for_all
              (function
                | '0' .. '9' | 'a' .. 'f' | 'A' .. 'F' -> true | _ -> false)
              hex)
    then raise Backend_failed
    else int_of_string ("0x" ^ hex)
  in
  if size = 0 then
    (* trailers, not passed on *)
    let rec trailers () = if line br <> "" then trailers () in
    trailers ()
  else (
    copy_exact br size emit;
    if line br <> "" then raise Backend_failed;
    copy_chunked br emit)

let rec copy_until_close br emit =
  match take_piece br max_int with
  | s ->
      emit s;
      copy_until_close br emit
  | exception End_of_file -> ()

type private_body = Bytes of string | Pieces_from of Ws_http.Body.t

(* A private worker returns a bounded JSON value, not a public HTTP response.
   Read the response independently of the upload: a worker's early refusal
   can close its read side before the complete recording arrived. *)
let private_json ~net ~clock ~socket ~meth ~path ~headers ~body ~max =
  let send_body flow = function
    | Bytes s -> Eio.Flow.copy_string s flow
    | Pieces_from source ->
        let chunk = Cstruct.create piece in
        let rec loop () =
          match Ws_http.Body.read_piece source chunk with
          | Ok 0 -> Eio.Flow.copy_string "0\r\n\r\n" flow
          | Ok n ->
              Eio.Flow.write flow
                [ Cstruct.of_string (Printf.sprintf "%x\r\n" n);
                  Cstruct.sub chunk 0 n; Cstruct.of_string "\r\n" ];
              loop ()
          | Error _ -> Eio.Flow.shutdown flow `Send
        in
        loop ()
  in
  let send_head flow =
    let b = Buffer.create 512 in
    let verb = match meth with `Get -> "GET" | `Post -> "POST" in
    let header (name, value) =
      if not (target_ok name) || String.exists (function '\r' | '\n' -> true | _ -> false) value
      then raise Backend_failed;
      Printf.bprintf b "%s: %s\r\n" name value
    in
    if not (target_ok path) then raise Backend_failed;
    Printf.bprintf b "%s %s HTTP/1.1\r\nHost: dictation\r\nConnection: close\r\n"
      verb path;
    List.iter header headers;
    (match body with
    | Bytes s -> Printf.bprintf b "Content-Length: %d\r\n" (String.length s)
    | Pieces_from _ -> Buffer.add_string b "Transfer-Encoding: chunked\r\n");
    Buffer.add_string b "\r\n";
    Eio.Flow.copy_string (Buffer.contents b) flow
  in
  let read_response flow =
    let br = Eio.Buf_read.of_flow ~max_size:16384 flow in
    let head = read_head br in
    let output = Buffer.create 1024 in
    let emit s =
      if String.length s > max - Buffer.length output then raise Backend_failed;
      Buffer.add_string output s
    in
    (match response_framing ~meth:`GET head with
    | Empty -> ()
    | Fixed n ->
        if n > max then raise Backend_failed;
        copy_exact br n emit
    | Chunked_body -> copy_chunked br emit
    | Until_close -> copy_until_close br emit);
    (head.status, Buffer.contents output)
  in
  match
    Eio.Time.with_timeout clock 20. (fun () ->
        Eio.Switch.run @@ fun sw ->
        let flow = Eio.Net.connect ~sw net (`Unix socket) in
        send_head flow;
        Eio.Fiber.fork_daemon ~sw (fun () ->
            (try send_body flow body with Eio.Io _ -> ());
            `Stop_daemon);
        Ok (read_response flow))
  with
  | Ok answer -> Ok answer
  | Error `Timeout -> Error `Unavailable
  | exception (Backend_failed | Eio.Io _ | Eio.Buf_read.Buffer_limit_exceeded) ->
      Error `Unavailable

let response_hop_by_hop =
  [
    "connection";
    "keep-alive";
    "proxy-connection";
    "te";
    "trailer";
    "transfer-encoding";
    "upgrade";
  ]

let status_line head =
  Printf.sprintf "HTTP/1.1 %d %s\r\n" head.status head.reason

let fields_text fields =
  String.concat "" (List.map (fun (n, v) -> n ^ ": " ^ v ^ "\r\n") fields)

let bad_gateway ~(request : Http.Request.t) output =
  let keep_alive = Http.Request.is_keep_alive request in
  send output
    (Printf.sprintf
       "HTTP/1.1 502 Bad Gateway\r\n\
        Content-Type: text/plain; charset=utf-8\r\n\
        Content-Length: 16\r\n\
        Connection: %s\r\n\
        \r\n\
        %s"
       (if keep_alive then "keep-alive" else "close")
       (if Http.Request.meth request = `HEAD then "" else "502: Bad Gateway"));
  if keep_alive then `Reusable else `Close

(* The response's head and body to the client; [`Reusable] when it ended
   where its framing says and the connection may carry another request. *)
let relay_response ~(request : Http.Request.t) br output head =
  let meth = Http.Request.meth request in
  let framing = response_framing ~meth head in
  let http_1_1 = Http.Request.version request = `HTTP_1_1 in
  let chunk_out =
    match framing with
    | Chunked_body | Until_close -> http_1_1
    | Empty | Fixed _ -> false
  in
  let keep_alive =
    Http.Request.is_keep_alive request
    &&
    match framing with
    | Chunked_body | Until_close -> chunk_out
    | Empty | Fixed _ -> true
  in
  let fields =
    List.filter
      (fun (n, _) ->
        not (List.mem (String.lowercase_ascii n) response_hop_by_hop))
      head.fields
  in
  let fields =
    fields
    @ (if chunk_out then [ ("Transfer-Encoding", "chunked") ] else [])
    @ [ ("Connection", if keep_alive then "keep-alive" else "close") ]
  in
  Eio.Buf_write.string output (status_line head);
  Eio.Buf_write.string output (fields_text fields);
  Eio.Buf_write.string output "\r\n";
  Eio.Buf_write.flush output;
  let emit = if chunk_out then send_chunk output else send output in
  (match framing with
  | Empty -> ()
  | Fixed n -> copy_exact br n emit
  | Chunked_body -> copy_chunked br emit
  | Until_close -> copy_until_close br emit);
  if chunk_out then send output "0\r\n\r\n";
  if keep_alive then `Reusable else `Close

(* Bytes both ways after a 101, until both sides end. *)
let tunnel ~clock connection input output backend br head =
  Eio.Buf_write.string output (status_line head);
  Eio.Buf_write.string output (fields_text head.fields);
  Eio.Buf_write.string output "\r\n";
  Eio.Buf_write.flush output;
  let backend_done, ended = Eio.Promise.create () in
  let client_to_backend () =
    let rec loop () =
      let s = take_piece input max_int in
      Eio.Flow.copy_string s backend;
      loop ()
    in
    match loop () with
    | () -> ()
    | exception End_of_file -> (
        try Eio.Flow.shutdown backend `Send with Eio.Io _ -> ())
    | exception Eio.Io _ -> ()
  in
  let backend_to_client () =
    (match copy_until_close br (send output) with
    | () -> Ws_http.Connection.shutdown connection `Send
    | exception (Eio.Io _ | Backend_failed) ->
        Ws_http.Connection.drop connection);
    Eio.Promise.resolve ended ()
  in
  Eio.Fiber.both
    (fun () ->
      Eio.Fiber.first client_to_backend (fun () ->
          Eio.Promise.await backend_done;
          Eio.Time.sleep clock upgrade_linger))
    backend_to_client;
  `Close

(* -------------------------------------------------------------- forward *)

(* What reaches the backend of the request's body. *)
type body_source =
  | Pieces of Ws_http.Body.t
      (** the owner's: as it comes (Ws_http's streamed mode), each piece due
          within body_timeout *)
  | Whole of string
      (** anyone else's: read before the backend is called, up to max_body
          within one body_timeout *)

exception Client_body_failed of Ws_http.Body.error

(* The body to the backend, framed again, one piece flushed before the next
   is read. *)
let pump source backend framing =
  let send n data =
    match framing with
    | Chunked _ ->
        Eio.Flow.copy_string (Printf.sprintf "%x\r\n%s\r\n" n data) backend
    | Length _ | No_body -> Eio.Flow.copy_string data backend
  in
  let finish () =
    match framing with
    | Chunked _ -> Eio.Flow.copy_string "0\r\n\r\n" backend
    | Length _ | No_body -> ()
  in
  match source with
  | Whole data ->
      if data <> "" then send (String.length data) data;
      finish ()
  | Pieces body ->
      let buf = Cstruct.create piece in
      let rec loop () =
        match Ws_http.Body.read_piece body buf with
        | Error e -> raise (Client_body_failed e)
        | Ok 0 -> finish ()
        | Ok n ->
            send n (Cstruct.to_string ~off:0 ~len:n buf);
            loop ()
      in
      loop ()

type pumped =
  | Sent
  | Backend_stopped_reading
  | Client_body_broken of Ws_http.Body.error

let exchange ~on_status ~net ~clock ~backend ~connection ~request ~source
    (breq : backend_request) input output =
  Eio.Switch.run @@ fun sw ->
  match
    Eio.Net.connect ~sw net (`Unix (Front_env.Backend_socket.path backend))
  with
  | exception Eio.Io _ -> bad_gateway ~request output
  | socket -> (
      match Eio.Flow.copy_string breq.head socket with
      | exception Eio.Io _ -> bad_gateway ~request output
      | () -> (
          let answered = ref false in
          let pumped, resolve = Eio.Promise.create () in
          Eio.Fiber.fork_daemon ~sw (fun () ->
              let result =
                match pump source socket breq.body with
                | () -> Sent
                | exception Client_body_failed e -> Client_body_broken e
                | exception Eio.Io _ -> Backend_stopped_reading
              in
              Eio.Promise.resolve resolve result;
              `Stop_daemon);
          let br =
            Eio.Buf_read.of_flow ~max_size:max_backend_head
              (timed_source ~clock socket)
          in
          (* the client broke its body, or left once it had sent it *)
          let watch () =
            match Eio.Promise.await pumped with
            | Client_body_broken e -> `Body_broken e
            | Sent | Backend_stopped_reading -> (
                match Eio.Buf_read.ensure input 1 with
                | () -> Eio.Fiber.await_cancel ()
                | exception End_of_file -> `Client_gone)
          in
          let respond () =
            match read_head br with
            | exception (Backend_failed | Eio.Io _) ->
                answered := true;
                `Answer (bad_gateway ~request output)
            | head when head.status = 101 && breq.upgrade ->
                on_status head.status;
                `Upgrade head
            | head -> (
                answered := true;
                on_status head.status;
                match relay_response ~request br output head with
                | ending -> `Answer ending
                | exception (Backend_failed | Eio.Io _) -> `Client_gone)
          in
          match Eio.Fiber.first respond watch with
          | `Answer ending -> ending
          | `Upgrade head -> (
              (* the relay reads the input: the body must be over *)
              match Eio.Promise.await pumped with
              | Sent | Backend_stopped_reading ->
                  tunnel ~clock connection input output socket br head
              | Client_body_broken _ ->
                  Ws_http.Connection.drop connection;
                  `Close)
          | `Body_broken ((`Malformed | `Too_large) as e) when not !answered ->
              (* a malformed body: 400, as aiohttp's parser answers; a body
                 above the streamed bound: 413. Then the end of the
                 connection: the backend never saw the end of the body *)
              let status, text =
                match e with
                | `Malformed -> ("400 Bad Request", "400: Bad Request")
                | `Too_large ->
                    ( "413 Request Entity Too Large",
                      "413: Request Entity Too Large" )
              in
              (try
                 Eio.Buf_write.string output
                   (Printf.sprintf
                      "HTTP/1.1 %s\r\n\
                       Content-Type: text/plain; charset=utf-8\r\n\
                       Content-Length: %d\r\n\
                       Connection: close\r\n\
                       \r\n\
                       %s"
                      status (String.length text) text);
                 Eio.Buf_write.flush output
               with Eio.Io _ -> ());
              `Close
          | `Body_broken (`Malformed | `Too_large | `Incomplete) | `Client_gone
            ->
              Ws_http.Connection.drop connection;
              `Close))

let forward ?(on_status = ignore) ~net ~clock ~backend ~pass connection request
    body : Ws_http.response_action =
  match backend_head ~peer:(Front_auth.peer pass) request with
  | None -> Ws_http.respond ~status:`Bad_request "400: Bad Request"
  | Some breq -> (
      let stream source =
        `Stream
          (fun input output ->
            exchange ~on_status ~net ~clock ~backend ~connection ~request
              ~source breq input output)
      in
      match Front_auth.owner pass with
      | Some _ -> stream (Pieces body)
      | None -> (
          (* no owner: the body never holds a backend connection *)
          match Ws_http.Body.read body with
          | Ok data -> stream (Whole data)
          | Error (`Too_large | `Malformed | `Incomplete) ->
              (* Ws_http answers the failure itself (413, or 400 and the
                 end, or the end): this response is never written *)
              Ws_http.respond ~status:`Bad_request "400: Bad Request"))

(* server.py's UPLOAD_MAX: the largest body api_upload reads. api_transcribe
   relays its body to the dictation service without a bound of its own (the
   front's is stricter there); every other route reads less (client_max_size,
   or its own bound). *)
let max_request_body = 200 * 1024 * 1024

let body_mode (request : Http.Request.t) : Ws_http.body_mode =
  let target = Http.Request.resource request in
  let served_by_front =
    String.starts_with ~prefix:"/ws/" target
    || target = "/static"
    || String.starts_with ~prefix:"/static/" target
    || String.starts_with ~prefix:"/static?" target
  in
  if served_by_front then Buffered else Streamed { max = max_request_body }
