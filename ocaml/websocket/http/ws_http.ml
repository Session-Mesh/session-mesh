(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Connection = struct
  type t = {
    socket : [ `Generic ] Eio.Net.stream_socket_ty Eio.Resource.t;
    mutable dropped : bool;
  }

  let shutdown t command =
    if not t.dropped then (
      (match command with `All -> t.dropped <- true | `Send -> ());
      try Eio.Flow.shutdown t.socket (command :> Eio.Flow.shutdown_command)
      with Eio.Io _ -> ())

  let drop t = shutdown t `All
  let dropped t = t.dropped
end

type limits = {
  max_connections : int;
  head_timeout : float;
  keep_alive_timeout : float;
  linger_timeout : float;
  max_drain : int;
  max_headers : int;
  max_field : int;
  max_name : int;
}

let default_limits =
  {
    max_connections = 256;
    head_timeout = 30.;
    keep_alive_timeout = 75.;
    linger_timeout = 10.;
    max_drain = 1024 * 1024;
    max_headers = 128;
    max_field = 8190;
    max_name = 1024;
  }

(* The method and the version around the target, with their blanks. *)
let request_line_slack = 32

(* RFC 9112, section 2.2: empty lines before the request line are ignored, as
   aiohttp does; at most this many bytes of them. *)
let max_leading = 64

(* The longest field line: the name, the colon, the value and some blanks. *)
let header_line_max l = l.max_name + 1 + l.max_field + 8

(* What the input buffer may hold while the head is incomplete: every line
   at its longest, and the line that is refused. *)
let head_max l =
  max_leading + l.max_field + request_line_slack + 2
  + ((l.max_headers + 1) * (header_line_max l + 2))
  + 2

(* ------------------------------------------------------------------ head *)

(* RFC 9110, section 5.6.2. *)
let is_tchar = function
  | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' -> true
  | '!' | '#' | '$' | '%' | '&' | '\'' | '*' | '+' | '-' | '.' | '^' | '_' | '`'
  | '|' | '~' ->
      true
  | _ -> false

let is_blank c = c = ' ' || c = '\t'

let index_in view c ~from ~until =
  let rec go i =
    if i >= until then None
    else if Cstruct.get_char view i = c then Some i
    else go (i + 1)
  in
  go from

let exists_in view ~from ~until f =
  let rec go i = i < until && (f (Cstruct.get_char view i) || go (i + 1)) in
  go from

(* The request line: the target (between the first and the last space) is
   at most [max_field] bytes; cohttp parses the rest. *)
let request_line_ok l view ~from ~until =
  until - from <= l.max_field + request_line_slack
  &&
  match index_in view ' ' ~from ~until with
  | None -> false
  | Some first ->
      let rec last i =
        if i <= first then first
        else if Cstruct.get_char view i = ' ' then i
        else last (i - 1)
      in
      let last = last (until - 1) in
      last > first && last - first - 1 <= l.max_field

(* A field line: a token name of at most [max_name] bytes, a colon, a value
   of at most [max_field] bytes once its surrounding blanks are removed; no
   blank before the colon, no control character but a tab. *)
let field_line_ok l view ~from ~until =
  match index_in view ':' ~from ~until with
  | None -> false
  | Some colon ->
      let name_ok =
        colon > from
        && colon - from <= l.max_name
        && not (exists_in view ~from ~until:colon (fun c -> not (is_tchar c)))
      in
      let v0 = ref (colon + 1) and v1 = ref until in
      while !v0 < !v1 && is_blank (Cstruct.get_char view !v0) do
        incr v0
      done;
      while !v1 > !v0 && is_blank (Cstruct.get_char view (!v1 - 1)) do
        decr v1
      done;
      name_ok
      && !v1 - !v0 <= l.max_field
      && not
           (exists_in view ~from:(colon + 1) ~until (fun c ->
                (c < ' ' && c <> '\t') || c = '\127'))

(* The scan of the head buffered so far: [pos] is the start of the first line
   not checked yet, [lines] the number of lines checked. Nothing is consumed
   before the head is complete, so the positions stay valid. *)
type scan = {
  mutable pos : int;
  mutable lines : int;
  mutable skip : int;  (** bytes of empty lines before the request line *)
}

type head = Complete | Need_more | Refused

let rec scan_head l st view =
  let len = Cstruct.length view in
  let cap =
    if st.lines = 0 then l.max_field + request_line_slack else header_line_max l
  in
  match index_in view '\n' ~from:st.pos ~until:(min len (st.pos + cap + 2)) with
  | None -> if len - st.pos > cap + 1 then Refused else Need_more
  | Some lf ->
      (* every line ends with CRLF: a bare LF is refused *)
      if lf = st.pos || Cstruct.get_char view (lf - 1) <> '\r' then Refused
      else
        let from = st.pos and until = lf - 1 in
        let accept () =
          st.pos <- lf + 1;
          st.lines <- st.lines + 1;
          scan_head l st view
        in
        if st.lines = 0 then
          if until = from && lf + 1 <= max_leading then (
            st.pos <- lf + 1;
            st.skip <- lf + 1;
            scan_head l st view)
          else if request_line_ok l view ~from ~until then accept ()
          else Refused
        else if until = from then Complete
        else if
          st.lines > l.max_headers
          (* a line that starts with a blank is obsolete line folding *)
          || is_blank (Cstruct.get_char view from)
          || not (field_line_ok l view ~from ~until)
        then Refused
        else accept ()

(* Until the whole head is buffered and checked. *)
let await_head l input =
  let st = { pos = 0; lines = 0; skip = 0 } in
  let rec loop () =
    match scan_head l st (Eio.Buf_read.peek input) with
    | Complete -> `Head st.skip
    | Refused -> `Refused
    | Need_more -> (
        match
          Eio.Buf_read.ensure input (Eio.Buf_read.buffered_bytes input + 1)
        with
        | () -> loop ()
        | exception End_of_file -> `Eof)
  in
  loop ()

(* --------------------------------------------------------------- framing *)

type framing = No_body | Fixed of int | Chunked

let all_digits s =
  s <> "" && String.for_all (function '0' .. '9' -> true | _ -> false) s

(* RFC 9112, section 6.3, decided once from the head, as aiohttp does:
   Transfer-Encoding with Content-Length, Content-Length repeated or not a
   plain decimal, Transfer-Encoding repeated or not ending with one
   [chunked] are refused. Host is required once in HTTP/1.1, at most once
   otherwise. *)
let framing (request : Http.Request.t) =
  let all = Http.Header.get_multi (Http.Request.headers request) in
  let host_ok =
    match (all "host", Http.Request.version request) with
    | [ _ ], _ | [], (`HTTP_1_0 | `Other _) -> true
    | [], `HTTP_1_1 | _ :: _ :: _, _ -> false
  in
  if not host_ok then None
  else
    match (all "transfer-encoding", all "content-length") with
    | [], [] -> Some No_body
    | [], [ n ] ->
        let n = String.trim n in
        (* leading zeros aside, 18 digits always fit in OCaml's int *)
        let significant =
          let i = ref 0 in
          while !i < String.length n - 1 && n.[!i] = '0' do
            incr i
          done;
          String.sub n !i (String.length n - !i)
        in
        if all_digits n && String.length significant <= 18 then
          match int_of_string significant with
          | 0 -> Some No_body
          | n -> Some (Fixed n)
        else None
    | [ te ], [] -> (
        let codings =
          String.split_on_char ',' te
          |> List.map (fun c -> String.lowercase_ascii (String.trim c))
        in
        match List.rev codings with
        | "chunked" :: before
          when (not (List.mem "chunked" before)) && not (List.mem "" before) ->
            Some Chunked
        | _ -> None)
    | [], _ :: _ :: _ | _ :: _, _ :: _ | _ :: _ :: _, [] -> None

(* ------------------------------------------------------------------ body *)

exception Bad_body

(* A line that ends with CRLF, at most [max] bytes before it. *)
let crlf_line input ~max =
  let rec loop () =
    let view = Eio.Buf_read.peek input in
    let len = Cstruct.length view in
    match index_in view '\n' ~from:0 ~until:(min len (max + 2)) with
    | Some lf ->
        if lf = 0 || Cstruct.get_char view (lf - 1) <> '\r' then raise Bad_body;
        let line = Cstruct.to_string ~off:0 ~len:(lf - 1) view in
        Eio.Buf_read.consume input (lf + 1);
        line
    | None ->
        if len >= max + 2 then raise Bad_body;
        Eio.Buf_read.ensure input (len + 1);
        loop ()
  in
  loop ()

let is_hex = function
  | '0' .. '9' | 'a' .. 'f' | 'A' .. 'F' -> true
  | _ -> false

(* A chunk size: hexadecimal digits, then nothing or an extension. *)
let chunk_size line =
  let n = String.length line in
  let i = ref 0 in
  while !i < n && is_hex line.[!i] do
    incr i
  done;
  if !i = 0 || !i > 15 || (!i < n && line.[!i] <> ';') then raise Bad_body;
  int_of_string ("0x" ^ String.sub line 0 !i)

type phase =
  | Size  (** a chunk size line next *)
  | Data of int  (** bytes left in the chunk or the fixed body *)
  | Crlf  (** the CRLF after a chunk's data *)
  | Trailers of int  (** trailer lines read so far *)
  | Done

module Body = struct
  type t = {
    input : Eio.Buf_read.t;
    limits : limits;
    chunked : bool;
    mutable phase : phase;
  }

  let rec single_read t buf =
    match t.phase with
    | Done -> raise End_of_file
    | Data 0 ->
        t.phase <- (if t.chunked then Crlf else Done);
        single_read t buf
    | Data left ->
        Eio.Buf_read.ensure t.input 1;
        let view = Eio.Buf_read.peek t.input in
        let n = min left (min (Cstruct.length view) (Cstruct.length buf)) in
        Cstruct.blit view 0 buf 0 n;
        Eio.Buf_read.consume t.input n;
        t.phase <- Data (left - n);
        n
    | Size ->
        (match chunk_size (crlf_line t.input ~max:t.limits.max_field) with
        | 0 -> t.phase <- Trailers 0
        | n -> t.phase <- Data n);
        single_read t buf
    | Crlf ->
        if crlf_line t.input ~max:0 <> "" then raise Bad_body;
        t.phase <- Size;
        single_read t buf
    | Trailers n ->
        if n > t.limits.max_headers then raise Bad_body;
        (match crlf_line t.input ~max:(header_line_max t.limits) with
        | "" -> t.phase <- Done
        | _ -> t.phase <- Trailers (n + 1));
        single_read t buf

  let read_methods = []
end

let body_handler = Eio.Flow.Pi.source (module Body)

let make_body input limits framing =
  let body chunked phase = { Body.input; limits; chunked; phase } in
  let b =
    match framing with
    | No_body -> body false Done
    | Fixed n -> body false (Data n)
    | Chunked -> body true Size
  in
  (b, (Eio.Resource.T (b, body_handler) :> Cohttp_eio.Body.t))

(* Reads what the handler left of the body, at most [max_drain] bytes: [true]
   when the body ended where its framing says. *)
let drain (b : Body.t) =
  let buf = Cstruct.create 4096 in
  let rec loop total =
    if total > b.limits.max_drain then false
    else
      match Body.single_read b buf with
      | n -> loop (total + n)
      | exception End_of_file -> b.phase = Done
  in
  try loop 0 with Bad_body -> false

(* ------------------------------------------------------------ connection *)

module Request_io = Cohttp.Request.Private.Make (Cohttp_eio.Private.IO)
module Response_io = Cohttp.Response.Private.Make (Cohttp_eio.Private.IO)

type response_action =
  [ `Expert of Http.Response.t * (Eio.Buf_read.t -> Eio.Buf_write.t -> unit)
  | `Response of Http.Response.t * string ]

let respond ?(headers = Http.Header.init ()) ~status body : response_action =
  `Response (Http.Response.make ~status ~headers (), body)

(* cohttp-eio's [respond_string]: the length, and [connection] from the
   request unless the handler set it; no body in the answer to HEAD. *)
let write_response request (response : Http.Response.t) body output =
  let headers = Http.Response.headers response in
  let headers =
    Http.Header.replace headers "content-length"
      (string_of_int (String.length body))
  in
  let headers =
    match Http.Header.get headers "connection" with
    | Some _ -> headers
    | None ->
        Http.Header.add headers "connection"
          (if Http.Request.is_keep_alive request then "keep-alive" else "close")
  in
  Response_io.write_header
    (Http.Response.make
       ~version:(Http.Response.version response)
       ~status:(Http.Response.status response)
       ~headers ())
    output;
  if Http.Request.meth request <> `HEAD then Eio.Buf_write.string output body;
  Eio.Buf_write.flush output

let bad_request output =
  Eio.Buf_write.string output
    "HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"

(* One request after the other until one ends the connection: a refusal, an
   upgrade, a request that is not keep-alive, a body that cannot be skipped,
   a timeout, the end of input. *)
let serve_connection ~clock ~limits connection conn input output handler =
  let timed seconds f =
    match Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) with
    | Ok r -> r
    | Error `Timeout -> `Timeout
  in
  let rec next ~first =
    (* the first head is due [head_timeout] after the accept; a later
       request's first byte [keep_alive_timeout] after the last response,
       then its head [head_timeout] after that byte *)
    let idle =
      if first then `Ready
      else
        timed limits.keep_alive_timeout (fun () ->
            match Eio.Buf_read.ensure input 1 with
            | () -> `Ready
            | exception End_of_file -> `Eof)
    in
    match idle with
    | `Eof | `Timeout -> ()
    | `Ready -> (
        match timed limits.head_timeout (fun () -> await_head limits input) with
        | `Eof | `Timeout -> ()
        | `Refused -> bad_request output
        | `Head skip -> (
            Eio.Buf_read.consume input skip;
            match Request_io.read input with
            | `Eof -> ()
            | `Invalid _ -> bad_request output
            | `Ok request -> (
                match framing request with
                | None -> bad_request output
                | Some framing -> (
                    let state, body = make_body input limits framing in
                    (* the handler runs without any of these timeouts *)
                    match handler connection conn request body with
                    | `Expert (response, k) ->
                        (* an upgrade: the connection is the handler's, and
                           never read for another request *)
                        Response_io.write_header response output;
                        k input output
                    | `Response (response, text) ->
                        write_response request response text output;
                        if
                          (not (Connection.dropped connection))
                          && Http.Request.is_keep_alive request
                          && timed limits.linger_timeout (fun () ->
                                 if drain state then `Drained else `Not_drained)
                             = `Drained
                        then next ~first:false))))
  in
  next ~first:true

let run ~clock ?(limits = default_limits) ?stop ~on_error socket handler =
  Eio.Net.run_server socket ~max_connections:limits.max_connections ?stop
    ~on_error (fun socket peer ->
      Eio.Switch.run @@ fun sw ->
      let connection =
        {
          Connection.socket :> [ `Generic ] Eio.Net.stream_socket_ty
                               Eio.Resource.t;
          dropped = false;
        }
      in
      let input = Eio.Buf_read.of_flow ~max_size:(head_max limits) socket in
      let conn =
        ((sw, peer), (Cohttp.Connection.create () [@ocaml.warning "-3"]))
      in
      try
        Eio.Buf_write.with_flow socket @@ fun output ->
        serve_connection ~clock ~limits connection conn input output handler;
        (* the last response, then a FIN, before the socket is closed with
           unread input (which resets it) *)
        Eio.Buf_write.flush output;
        Connection.shutdown connection `Send
      with
      | Eio.Io _ when Connection.dropped connection ->
          (* the writer of a dropped connection failed on its pending bytes *)
          ()
      | Eio.Io (Eio.Net.E (Connection_reset _), _) -> ()
      | Eio.Buf_read.Buffer_limit_exceeded | End_of_file | Bad_body -> ())

let websocket ?(on_end = ignore) ~clock config connection key app :
    response_action =
  let response =
    Http.Response.make ~status:`Switching_protocols
      ~headers:(Http.Header.of_list (Ws_handshake.response_headers key))
      ()
  in
  `Expert
    ( response,
      fun input output ->
        (* the head is written without being flushed *)
        Eio.Buf_write.flush output;
        on_end
          (Ws_conn.serve ~clock config ~input ~output
             ~shutdown:(Connection.shutdown connection)
             app) )
