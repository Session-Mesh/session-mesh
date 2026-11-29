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
  body_timeout : float;
  max_body : int;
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
    body_timeout = 30.;
    max_body = 1024 * 1024;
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

let index_in get c ~from ~until =
  let rec go i =
    if i >= until then None else if get i = c then Some i else go (i + 1)
  in
  go from

let exists_in get ~from ~until f =
  let rec go i = i < until && (f (get i) || go (i + 1)) in
  go from

(* The methods aiohttp's parser (llhttp) accepts in HTTP, CONNECT aside: it
   is refused, the server has no CONNECT route. *)
let methods =
  [
    "GET";
    "HEAD";
    "POST";
    "PUT";
    "DELETE";
    "OPTIONS";
    "PATCH";
    "TRACE";
    "COPY";
    "LOCK";
    "MKCOL";
    "MOVE";
    "PROPFIND";
    "PROPPATCH";
    "SEARCH";
    "UNLOCK";
    "BIND";
    "REBIND";
    "UNBIND";
    "ACL";
    "REPORT";
    "MKACTIVITY";
    "CHECKOUT";
    "MERGE";
    "M-SEARCH";
    "NOTIFY";
    "SUBSCRIBE";
    "UNSUBSCRIBE";
    "PURGE";
    "MKCALENDAR";
    "LINK";
    "UNLINK";
    "SOURCE";
    "QUERY";
  ]

let is_alpha = function 'a' .. 'z' | 'A' .. 'Z' -> true | _ -> false

(* The bytes of a host in an absolute-form target that aiohttp accepts
   (measured byte by byte), with [:], [[] and []] for a port and an IPv6
   address. *)
let is_host_char = function
  | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' -> true
  | '!' | '$' | '%' | '&' | '\'' | '(' | ')' | '*' | '+' | ',' | '-' | '.' | ';'
  | '=' | '@' | '_' | '~' | ':' | '[' | ']' ->
      true
  | _ -> false

(* A target as aiohttp accepts it: visible ASCII only (no control, blank,
   DEL or byte above 127), and an origin form ([/...]), an asterisk form
   ([*...]), or an absolute form whose scheme is letters followed by [://]. *)
let target_ok get ~from ~until =
  (* an empty target starts at the last space of the request line, which
     none of the forms below accepts *)
  (not (exists_in get ~from ~until (fun c -> c <= ' ' || c >= '\127')))
  &&
  match get from with
  | '/' | '*' -> true
  | _ ->
      let rec scheme i =
        if i < until && is_alpha (get i) then scheme (i + 1) else i
      in
      let s = scheme from in
      s > from
      && s + 3 <= until
      && get s = ':'
      && get (s + 1) = '/'
      && get (s + 2) = '/'
      &&
      let rec host i =
        i >= until
        ||
        match get i with
        | '/' | '?' -> true
        | c -> is_host_char c && host (i + 1)
      in
      host (s + 3)

(* The request line: a method from [methods], one space, a target of at most
   [max_field] bytes (between the first and the last space) accepted by
   [target_ok]; cohttp parses the version. *)
let request_line_ok l get ~from ~until =
  until - from <= l.max_field + request_line_slack
  &&
  match index_in get ' ' ~from ~until with
  | None -> false
  | Some first ->
      let rec last i =
        if i <= first then first else if get i = ' ' then i else last (i - 1)
      in
      let last = last (until - 1) in
      last > first
      && last - first - 1 <= l.max_field
      && List.mem (String.init (first - from) (fun i -> get (from + i))) methods
      && target_ok get ~from:(first + 1) ~until:last

(* A field line: a token name of at most [max_name] bytes, a colon, a value
   of at most [max_field] bytes from its first byte that is not a blank to
   the end of the line (trailing blanks count, as in aiohttp); no blank
   before the colon, no control character but a tab. Returns where the value
   starts. *)
let field_line l get ~from ~until =
  match index_in get ':' ~from ~until with
  | None -> None
  | Some colon ->
      let name_ok =
        colon > from
        && colon - from <= l.max_name
        && not (exists_in get ~from ~until:colon (fun c -> not (is_tchar c)))
      in
      let rec skip i =
        if i < until && is_blank (get i) then skip (i + 1) else i
      in
      let v0 = skip (colon + 1) in
      if
        name_ok
        && until - v0 <= l.max_field
        && not
             (exists_in get ~from:(colon + 1) ~until (fun c ->
                  (c < ' ' && c <> '\t') || c = '\127'))
      then Some (colon, v0)
      else None

let name_is get ~from ~colon name =
  colon - from = String.length name
  &&
  let rec same i =
    i >= String.length name
    || (Char.lowercase_ascii (get (from + i)) = name.[i] && same (i + 1))
  in
  same 0

(* The scan of the head buffered so far: [pos] is the start of the first line
   not checked yet, [lines] the number of lines checked. Nothing is consumed
   before the head is complete, so the positions stay valid. [expect] and
   [transfer_encoding] are the raw values (leading blanks removed, trailing
   ones kept) of the first [Expect] and the last [Transfer-Encoding]: cohttp
   trims them, aiohttp does not. *)
type scan = {
  mutable pos : int;
  mutable lines : int;
  mutable skip : int;  (** bytes of empty lines before the request line *)
  mutable expect : string option;
  mutable transfer_encoding : string option;
}

type head = Complete | Need_more | Refused

let rec scan_head l st view =
  let get = Cstruct.get_char view in
  let len = Cstruct.length view in
  let cap =
    if st.lines = 0 then l.max_field + request_line_slack else header_line_max l
  in
  match index_in get '\n' ~from:st.pos ~until:(min len (st.pos + cap + 2)) with
  | None -> if len - st.pos > cap + 1 then Refused else Need_more
  | Some lf -> (
      if
        (* every line ends with CRLF: a bare LF is refused *)
        lf = st.pos || get (lf - 1) <> '\r'
      then Refused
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
          else if request_line_ok l get ~from ~until then accept ()
          else Refused
        else if until = from then Complete
        else if st.lines > l.max_headers then Refused
        else
          (* a line that starts with a blank (obsolete line folding) has a
             blank in its name, or no colon: [field_line] refuses it *)
          match field_line l get ~from ~until with
          | None -> Refused
          | Some (colon, v0) ->
              let value () = Cstruct.to_string ~off:v0 ~len:(until - v0) view in
              if name_is get ~from ~colon "expect" && st.expect = None then
                st.expect <- Some (value ());
              if name_is get ~from ~colon "transfer-encoding" then
                st.transfer_encoding <- Some (value ());
              accept ())

(* Until the whole head is buffered and checked. *)
let await_head l input =
  let st =
    { pos = 0; lines = 0; skip = 0; expect = None; transfer_encoding = None }
  in
  let rec loop () =
    match scan_head l st (Eio.Buf_read.peek input) with
    | Complete -> `Head st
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

let trim_blanks ~trailing s =
  let n = String.length s in
  let i = ref 0 and j = ref n in
  while !i < n && is_blank s.[!i] do
    incr i
  done;
  while !j > !i && trailing s.[!j - 1] do
    decr j
  done;
  String.sub s !i (!j - !i)

(* The codings of a raw [Transfer-Encoding] value, lower case: blanks around
   each are removed, but after the last one only spaces (aiohttp refuses
   [chunked] followed by a tab). *)
let codings raw =
  let parts = String.split_on_char ',' raw in
  let n = List.length parts in
  List.mapi
    (fun i c ->
      String.lowercase_ascii
        (trim_blanks c
           ~trailing:(if i = n - 1 then fun c -> c = ' ' else is_blank)))
    parts

(* RFC 9112, section 6.3, decided once from the head, as aiohttp does:
   Transfer-Encoding with Content-Length, Content-Length repeated or not a
   plain decimal, Transfer-Encoding repeated or not ending with one
   [chunked] are refused. Host is required once in HTTP/1.1, at most once
   otherwise. *)
let framing (request : Http.Request.t) ~transfer_encoding =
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
    | [ _ ], [] -> (
        match Option.map codings transfer_encoding with
        | Some codings -> (
            match List.rev codings with
            | "chunked" :: before
              when (not (List.mem "chunked" before)) && not (List.mem "" before)
              ->
                Some Chunked
            | _ -> None)
        | None -> None)
    | [], _ :: _ :: _ | _ :: _, _ :: _ | _ :: _ :: _, [] -> None

(* ------------------------------------------------------------------ body *)

exception Bad_body

(* A line that ends with CRLF, at most [max] bytes before it. *)
let crlf_line input ~max =
  let rec loop () =
    let view = Eio.Buf_read.peek input in
    let len = Cstruct.length view in
    match
      index_in (Cstruct.get_char view) '\n' ~from:0 ~until:(min len (max + 2))
    with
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

(* RFC 9110, section 5.6.4, as aiohttp accepts it in a chunk extension. *)
let is_qdtext c =
  c = '\t' || c = ' ' || c = '!'
  || (c >= '#' && c <= '[')
  || (c >= ']' && c <= '~')
  || c >= '\128'

let is_quoted_pair c = c = '\t' || (c >= ' ' && c <= '~') || c >= '\128'

(* Chunk extensions as aiohttp accepts them: [;name], [;name=token] or
   [;name="quoted"], one after the other with no blank anywhere; a name is
   empty only before [=]. *)
let extensions_ok line i =
  let n = String.length line in
  let rec token i = if i < n && is_tchar line.[i] then token (i + 1) else i in
  let rec exts i = i = n || (line.[i] = ';' && name (i + 1))
  and name i =
    let j = token i in
    if j < n && line.[j] = '=' then value (j + 1) else j > i && exts j
  and value i =
    if i < n && line.[i] = '"' then quoted (i + 1) else exts (token i)
  and quoted i =
    i < n
    &&
    match line.[i] with
    | '"' -> exts (i + 1)
    | '\\' -> i + 1 < n && is_quoted_pair line.[i + 1] && quoted (i + 2)
    | c -> is_qdtext c && quoted (i + 1)
  in
  exts i

(* A chunk size: hexadecimal digits (above 16 once the leading zeros are
   removed, aiohttp refuses the size), then the extensions. A size beyond
   OCaml's int is taken as [max_int]: no body bound lets it complete. *)
let chunk_size line =
  let n = String.length line in
  let i = ref 0 in
  while !i < n && is_hex line.[!i] do
    incr i
  done;
  let zeros = ref 0 in
  while !zeros < !i - 1 && line.[!zeros] = '0' do
    incr zeros
  done;
  let digits = !i - !zeros in
  if !i = 0 || digits > 16 || not (extensions_ok line !i) then raise Bad_body;
  if digits > 15 then max_int
  else int_of_string ("0x" ^ String.sub line !zeros digits)

let forbidden_trailers = [ "content-length"; "transfer-encoding"; "host" ]

type phase =
  | Size  (** a chunk size line next *)
  | Data of int  (** bytes left in the chunk or the fixed body *)
  | Crlf  (** the CRLF after a chunk's data *)
  | Trailers of int  (** trailer lines read so far *)
  | Done

module Body = struct
  type error = [ `Too_large | `Malformed | `Incomplete ]

  type t = {
    input : Eio.Buf_read.t;
    limits : limits;
    chunked : bool;
    head_fields : int;  (** field lines in the head, for the trailers' bound *)
    within : float -> (unit -> unit) -> bool;
        (** runs within so many seconds: [false] on timeout *)
    data : Buffer.t;  (** what was read of the body *)
    mutable phase : phase;
    mutable failure : error option;
  }

  (* At most [Cstruct.length buf] bytes of the body; [0] at its end. *)
  let rec fill t buf =
    match t.phase with
    | Done -> 0
    | Data 0 ->
        t.phase <- (if t.chunked then Crlf else Done);
        fill t buf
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
        fill t buf
    | Crlf ->
        (* a line of at most 0 bytes: anything but CRLF is [Bad_body] *)
        let (_ : string) = crlf_line t.input ~max:0 in
        t.phase <- Size;
        fill t buf
    | Trailers n -> (
        (* a trailer line is at most [max_field] bytes, and the head's and
           the trailers' fields at most [max_headers]: within aiohttp's
           bounds *)
        let line = crlf_line t.input ~max:t.limits.max_field in
        if line = "" then (
          t.phase <- Done;
          fill t buf)
        else if t.head_fields + n + 1 > t.limits.max_headers then raise Bad_body
        else
          let get = String.get line in
          match field_line t.limits get ~from:0 ~until:(String.length line) with
          | Some (colon, _)
            when not
                   (List.exists (name_is get ~from:0 ~colon) forbidden_trailers)
            ->
              t.phase <- Trailers (n + 1);
              fill t buf
          | Some _ | None -> raise Bad_body)

  (* Reads into [data] until the end of the body or more than [max] bytes,
     within [body_timeout]. *)
  let load t ~max =
    let buf = Cstruct.create 65536 in
    let rec loop () =
      if Buffer.length t.data <= max then
        match
          fill t
            (Cstruct.sub buf 0 (min 65536 (max + 1 - Buffer.length t.data)))
        with
        | 0 -> ()
        | n ->
            Buffer.add_string t.data (Cstruct.to_string ~len:n buf);
            loop ()
    in
    match t.within t.limits.body_timeout loop with
    | true -> if t.phase = Done then Ok () else Error `Too_large
    | false -> Error `Incomplete
    | exception (Bad_body | Eio.Buf_read.Buffer_limit_exceeded) ->
        Error `Malformed
    | exception End_of_file -> Error `Incomplete

  let read ?max t =
    let max = Option.value max ~default:t.limits.max_body in
    let result =
      match t.failure with
      | Some e -> Error e
      | None -> (
          match load t ~max with
          | Ok () when Buffer.length t.data <= max ->
              Ok (Buffer.contents t.data)
          | Ok () -> Error `Too_large
          | Error e -> Error e)
    in
    (match result with Error e -> t.failure <- Some e | Ok _ -> ());
    result

  (* Reads and discards the rest, at most [max_drain] bytes: [true] when the
     body ended where its framing says. *)
  let drain t =
    let buf = Cstruct.create 4096 in
    let rec loop total =
      total <= t.limits.max_drain
      && match fill t buf with 0 -> true | n -> loop (total + n)
    in
    try loop 0 with Bad_body | End_of_file -> false
end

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

(* aiohttp's [_default_expect_handler], before any handler: in HTTP/1.1, the
   first [Expect] field (its raw value: leading blanks removed, trailing ones
   kept) is ignored when empty, answered with 100 Continue when it is
   [100-continue] in any case, and refused with 417 otherwise. *)
let expectation request (st : scan) =
  match (Http.Request.version request, st.expect) with
  | `HTTP_1_1, Some v when v <> "" ->
      if String.lowercase_ascii v = "100-continue" then `Continue else `Failed v
  | `HTTP_1_1, (Some _ | None) | (`HTTP_1_0 | `Other _), _ -> `None

(* One request after the other until one ends the connection: a refusal, an
   upgrade, a request that is not keep-alive, a body that cannot be read or
   skipped, a timeout, the end of input. *)
let serve_connection ~clock ~limits connection conn input output handler =
  let timed seconds f =
    match Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) with
    | Ok r -> r
    | Error `Timeout -> `Timeout
  in
  let within seconds f =
    match Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) with
    | Ok () -> true
    | Error `Timeout -> false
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
        | `Head st -> (
            Eio.Buf_read.consume input st.skip;
            match Request_io.read input with
            | `Eof -> ()
            | `Invalid _ -> bad_request output
            | `Ok request -> (
                match
                  framing request ~transfer_encoding:st.transfer_encoding
                with
                | None -> bad_request output
                | Some framing -> (
                    let body =
                      {
                        Body.input;
                        limits;
                        chunked = framing = Chunked;
                        head_fields = st.lines - 1;
                        within;
                        data = Buffer.create 0;
                        phase =
                          (match framing with
                          | No_body -> Done
                          | Fixed n -> Data n
                          | Chunked -> Size);
                        failure = None;
                      }
                    in
                    (* a response, then the rest of the body skipped and the
                       next request, unless the connection ends *)
                    let answer response text =
                      write_response request response text output;
                      if
                        (not (Connection.dropped connection))
                        && Http.Request.is_keep_alive request
                        && timed limits.linger_timeout (fun () ->
                               if Body.drain body then `Drained
                               else `Not_drained)
                           = `Drained
                      then next ~first:false
                    in
                    let status status text =
                      answer (Http.Response.make ~status ()) text
                    in
                    match expectation request st with
                    | `Failed v ->
                        status `Expectation_failed ("Unknown Expect: " ^ v)
                    | (`Continue | `None) as e -> (
                        if e = `Continue then (
                          Eio.Buf_write.string output
                            "HTTP/1.1 100 Continue\r\n\r\n";
                          Eio.Buf_write.flush output);
                        (* the body is read before the handler runs, up to
                           max_body: a malformed one is refused as aiohttp
                           does, before any handler *)
                        match Body.load body ~max:limits.max_body with
                        | Error `Malformed -> bad_request output
                        | Error `Incomplete -> ()
                        | Ok () | Error `Too_large -> (
                            let action = handler connection conn request body in
                            match (body.failure, action) with
                            | Some `Malformed, _ -> bad_request output
                            | Some `Incomplete, _ -> ()
                            | Some `Too_large, _ ->
                                status `Request_entity_too_large
                                  "Request Entity Too Large"
                            | None, `Expert (response, k) ->
                                (* an upgrade: the connection is the
                                   handler's, and never read for another
                                   request *)
                                Response_io.write_header response output;
                                k input output
                            | None, `Response (response, text) ->
                                answer response text))))))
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
