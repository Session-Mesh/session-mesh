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
    mutable proven : bool;
    mutable on_promote : unit -> unit;
        (** leaves the unproven pool; set by [run] *)
  }

  let shutdown t command =
    if not t.dropped then (
      (match command with `All -> t.dropped <- true | `Send -> ());
      try Eio.Flow.shutdown t.socket (command :> Eio.Flow.shutdown_command)
      with Eio.Io _ -> ())

  let drop t = shutdown t `All
  let dropped t = t.dropped

  let promote t =
    if not t.proven then (
      t.proven <- true;
      let leave = t.on_promote in
      t.on_promote <- ignore;
      leave ())

  let proven t = t.proven
end

type limits = {
  max_connections : int;
  reserved : int;
  max_unproven_per_peer : int;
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
    reserved = 0;
    max_unproven_per_peer = max_int;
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
   trims them, aiohttp does not. [fields] are every field line so, latest
   first. *)
type scan = {
  mutable pos : int;
  mutable lines : int;
  mutable skip : int;  (** bytes of empty lines before the request line *)
  mutable expect : string option;
  mutable transfer_encoding : string option;
  mutable fields : (string * string) list;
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
              st.fields <-
                (Cstruct.to_string ~off:from ~len:(colon - from) view, value ())
                :: st.fields;
              if name_is get ~from ~colon "expect" && st.expect = None then
                st.expect <- Some (value ());
              if name_is get ~from ~colon "transfer-encoding" then
                st.transfer_encoding <- Some (value ());
              accept ())

(* Until the whole head is buffered and checked. *)
let await_head l input =
  let st =
    {
      pos = 0;
      lines = 0;
      skip = 0;
      expect = None;
      transfer_encoding = None;
      fields = [];
    }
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

type body_mode = Buffered | Streamed of { max : int }

module Body = struct
  type error = [ `Too_large | `Malformed | `Incomplete ]

  type t = {
    input : Eio.Buf_read.t;
    limits : limits;
    mode : body_mode;
    mutable streamed : int;  (** bytes given by [read_piece] *)
    chunked : bool;
    head_fields : int;  (** field lines in the head, for the trailers' bound *)
    within_deadline : (unit -> unit) -> bool;
        (** runs until the body's deadline, [body_timeout] after the head:
            [false] when it passes first *)
    within_piece : (unit -> unit) -> bool;
        (** runs within [body_timeout] from now: [false] when it passes first;
            each streamed piece's own bound *)
    data : Buffer.t;  (** what was read of the body *)
    mutable phase : phase;
    mutable failure : error option;
  }

  (* Reads the framing up to the next payload byte or the end of the body,
     without consuming any payload. *)
  let rec settle t =
    match t.phase with
    | Done -> `Done
    | Data 0 ->
        t.phase <- (if t.chunked then Crlf else Done);
        settle t
    | Data left -> `Data left
    | Size ->
        (match chunk_size (crlf_line t.input ~max:t.limits.max_field) with
        | 0 -> t.phase <- Trailers 0
        | n -> t.phase <- Data n);
        settle t
    | Crlf ->
        (* a line of at most 0 bytes: anything but CRLF is [Bad_body] *)
        let (_ : string) = crlf_line t.input ~max:0 in
        t.phase <- Size;
        settle t
    | Trailers n -> (
        (* a trailer line is at most [max_field] bytes, and the head's and
           the trailers' fields at most [max_headers]: within aiohttp's
           bounds *)
        let line = crlf_line t.input ~max:t.limits.max_field in
        if line = "" then (
          t.phase <- Done;
          settle t)
        else if t.head_fields + n + 1 > t.limits.max_headers then raise Bad_body
        else
          let get = String.get line in
          match field_line t.limits get ~from:0 ~until:(String.length line) with
          | Some (colon, _)
            when not
                   (List.exists (name_is get ~from:0 ~colon) forbidden_trailers)
            ->
              t.phase <- Trailers (n + 1);
              settle t
          | Some _ | None -> raise Bad_body)

  (* At most [Cstruct.length buf] bytes of the body; [0] only at its end, so
     [buf] is never empty. *)
  let fill t buf =
    if Cstruct.length buf = 0 then invalid_arg "Ws_http.Body.fill";
    match settle t with
    | `Done -> 0
    | `Data left ->
        Eio.Buf_read.ensure t.input 1;
        let view = Eio.Buf_read.peek t.input in
        let n = min left (min (Cstruct.length view) (Cstruct.length buf)) in
        Cstruct.blit view 0 buf 0 n;
        Eio.Buf_read.consume t.input n;
        t.phase <- Data (left - n);
        n

  (* Reads into [data] until the end of the body or more than [max] bytes,
     before the body's deadline. *)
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
    let result () = if t.phase = Done then Ok () else Error `Too_large in
    (* nothing left to read: no deadline, a handler may read a body that was
       complete before it ran whenever it likes *)
    if t.phase = Done || Buffer.length t.data > max then result ()
    else
      match t.within_deadline loop with
      | true -> result ()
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
          (* pieces already given in streamed mode are not kept *)
          let given =
            match t.mode with Streamed _ -> t.streamed > 0 | Buffered -> false
          in
          if given then Error `Incomplete
          else
            match load t ~max with
            | Ok () when Buffer.length t.data <= max ->
                Ok (Buffer.contents t.data)
            | Ok () -> Error `Too_large
            | Error e -> Error e)
    in
    (match result with Error e -> t.failure <- Some e | Ok _ -> ());
    result

  let fail t e =
    t.failure <- Some e;
    Error e

  let read_piece t buf =
    match (t.failure, t.mode) with
    | Some e, _ -> Error e
    | None, Buffered ->
        (* loaded before the handler: given whole, or [`Too_large] *)
        if t.phase <> Done then fail t `Too_large
        else
          let left = Buffer.length t.data - t.streamed in
          let n = min left (Cstruct.length buf) in
          Cstruct.blit_from_string (Buffer.sub t.data t.streamed n) 0 buf 0 n;
          t.streamed <- t.streamed + n;
          Ok n
    | None, Streamed { max } -> (
        let room = min (Cstruct.length buf) (max + 1 - t.streamed) in
        let got = ref 0 in
        match
          t.within_piece (fun () -> got := fill t (Cstruct.sub buf 0 room))
        with
        | false -> fail t `Incomplete
        | true ->
            t.streamed <- t.streamed + !got;
            if t.streamed > max then fail t `Too_large else Ok !got
        | exception (Bad_body | Eio.Buf_read.Buffer_limit_exceeded) ->
            fail t `Malformed
        | exception End_of_file -> fail t `Incomplete)

  (* Reads and discards the rest, at most [max_drain] bytes of payload (its
     framing is read past the bound, to find the end): [true] when the body
     ended where its framing says. *)
  let drain t =
    let buf = Cstruct.create 4096 in
    let rec loop left =
      match settle t with
      | `Done -> true
      | `Data _ when left = 0 -> false
      | `Data _ -> loop (left - fill t (Cstruct.sub buf 0 (min 4096 left)))
    in
    match t.failure with
    | Some (`Malformed | `Incomplete) -> false
    | Some `Too_large | None -> (
        try loop t.limits.max_drain with Bad_body | End_of_file -> false)
end

(* ------------------------------------------------------------ connection *)

module Request_io = Cohttp.Request.Private.Make (Cohttp_eio.Private.IO)
module Response_io = Cohttp.Response.Private.Make (Cohttp_eio.Private.IO)

type stream_end = [ `Reusable | `Close ]

type response_action =
  [ `Expert of Http.Response.t * (Eio.Buf_read.t -> Eio.Buf_write.t -> unit)
  | `Response of Http.Response.t * string
  | `Stream of Eio.Buf_read.t -> Eio.Buf_write.t -> stream_end ]

let respond ?(headers = Http.Header.init ()) ~status body : response_action =
  `Response (Http.Response.make ~status ~headers (), body)

(* A [close] token in a [Connection] field, in any case. *)
let says_close headers =
  List.exists
    (fun v ->
      List.exists
        (fun token -> String.lowercase_ascii (String.trim token) = "close")
        (String.split_on_char ',' v))
    (Http.Header.get_multi headers "connection")

(* aiohttp's [should_remove_content_length] and [must_be_empty_body]: no
   length and no body for 1xx, 204 and 304. *)
let without_body status =
  let code = Http.Status.to_int status in
  (code >= 100 && code < 200) || code = 204 || code = 304

(* cohttp-eio's [respond_string]: the length (no [Transfer-Encoding]: the
   string is the whole body), and [connection] from the request unless the
   handler set it; no body in the answer to HEAD, nor length or body for the
   statuses of [without_body]. Returns whether the connection may carry
   another request: neither the request nor the response closes it. *)
let write_response request (response : Http.Response.t) body output =
  let status = Http.Response.status response in
  let headers =
    Http.Header.remove (Http.Response.headers response) "transfer-encoding"
  in
  let headers =
    if without_body status then Http.Header.remove headers "content-length"
    else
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
       ~status ~headers ())
    output;
  if Http.Request.meth request <> `HEAD && not (without_body status) then
    Eio.Buf_write.string output body;
  Eio.Buf_write.flush output;
  Http.Request.is_keep_alive request && not (says_close headers)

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
let serve_connection ~clock ~limits ~body_mode connection conn input output
    handler =
  let timed seconds f =
    match Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) with
    | Ok r -> r
    | Error `Timeout -> `Timeout
  in
  let until deadline f =
    let left = deadline -. Eio.Time.now clock in
    left > 0.
    &&
    match Eio.Time.with_timeout clock left (fun () -> Ok (f ())) with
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
                (* the field values as aiohttp reads them: leading blanks
                   removed, trailing ones kept (cohttp trims both), so a
                   credential or an origin is compared as server.py does *)
                let request =
                  {
                    request with
                    Http.Request.headers =
                      Http.Header.of_list (List.rev st.fields);
                  }
                in
                match
                  framing request ~transfer_encoding:st.transfer_encoding
                with
                | None -> bad_request output
                | Some framing -> (
                    let deadline = Eio.Time.now clock +. limits.body_timeout in
                    let mode = body_mode request in
                    let body =
                      {
                        Body.input;
                        limits;
                        mode;
                        streamed = 0;
                        chunked = framing = Chunked;
                        head_fields = st.lines - 1;
                        within_deadline = until deadline;
                        within_piece =
                          (fun f ->
                            until (Eio.Time.now clock +. limits.body_timeout) f);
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
                    let continue_after ~keep_alive =
                      if
                        (not (Connection.dropped connection))
                        && keep_alive
                        && timed limits.linger_timeout (fun () ->
                               if Body.drain body then `Drained
                               else `Not_drained)
                           = `Drained
                      then next ~first:false
                    in
                    let answer response text =
                      continue_after
                        ~keep_alive:
                          (write_response request response text output)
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
                        (* buffered, the body is read before the handler
                           runs, up to max_body: a malformed one is refused
                           as aiohttp does, before any handler; streamed,
                           the handler reads it *)
                        match
                          match mode with
                          | Buffered -> Body.load body ~max:limits.max_body
                          | Streamed _ -> Ok ()
                        with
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
                            | None, `Expert _ when body.phase <> Done ->
                                (* the new protocol's bytes start after the
                                   request: an upgrade with body bytes still
                                   unread would read them as its own *)
                                bad_request output
                            | None, `Expert (response, k) ->
                                (* an upgrade: the connection is the
                                   handler's, and never read for another
                                   request *)
                                Response_io.write_header response output;
                                k input output
                            | None, `Response (response, text) ->
                                answer response text
                            | None, `Stream write -> (
                                match write input output with
                                | `Reusable ->
                                    Eio.Buf_write.flush output;
                                    continue_after
                                      ~keep_alive:
                                        (Http.Request.is_keep_alive request)
                                | `Close -> ())))))))
  in
  next ~first:true

(* The connections of one [run]. At most [max_connections] at a time (the
   others wait in the listen backlog). The unproven ones, which no handler
   promoted, at most [max_connections - reserved]: a new connection drops
   the oldest unproven one when they are that many, so connections nobody
   proved cannot keep a promoted one out. At most [max_unproven_per_peer]
   unproven ones per capped peer: beyond, a new one is closed at once. *)
type pool = {
  mutable total : int;
  freed : Eio.Condition.t;
  unproven : (int, Connection.t * string option) Hashtbl.t;
  order : int Queue.t;  (** unproven ids, oldest first; stale ones skipped *)
  per_peer : (string, int) Hashtbl.t;  (** unproven connections per peer *)
  mutable next_id : int;
}

let peer_count pool key =
  Option.value ~default:0 (Hashtbl.find_opt pool.per_peer key)

let leave_unproven pool id =
  match Hashtbl.find_opt pool.unproven id with
  | None -> ()
  | Some (_, key) ->
      Hashtbl.remove pool.unproven id;
      Option.iter
        (fun k ->
          match peer_count pool k with
          | n when n <= 1 -> Hashtbl.remove pool.per_peer k
          | n -> Hashtbl.replace pool.per_peer k (n - 1))
        key

let rec evict_oldest pool =
  match Queue.take_opt pool.order with
  | None -> ()
  | Some id -> (
      match Hashtbl.find_opt pool.unproven id with
      | None -> evict_oldest pool
      | Some (connection, _) ->
          leave_unproven pool id;
          Connection.drop connection)

(* The ids of connections that ended or were promoted are left in [order]
   until an eviction meets them: compacted when they dominate. *)
let compact pool =
  if Queue.length pool.order > (2 * Hashtbl.length pool.unproven) + 64 then (
    let live = Queue.create () in
    Queue.iter
      (fun id -> if Hashtbl.mem pool.unproven id then Queue.add id live)
      pool.order;
    Queue.clear pool.order;
    Queue.transfer live pool.order)

let serve_socket ~clock ~limits ~body_mode handler socket peer connection =
  Eio.Switch.run @@ fun sw ->
  let input = Eio.Buf_read.of_flow ~max_size:(head_max limits) socket in
  let conn =
    ((sw, peer), (Cohttp.Connection.create () [@ocaml.warning "-3"]))
  in
  try
    Eio.Buf_write.with_flow socket @@ fun output ->
    serve_connection ~clock ~limits ~body_mode connection conn input output
      handler;
    (* the last response, then a FIN, before the socket is closed with unread
       input (which resets it) *)
    Eio.Buf_write.flush output;
    Connection.shutdown connection `Send
  with
  | Eio.Io _ when Connection.dropped connection ->
      (* the writer of a dropped connection failed on its pending bytes *)
      ()
  | Eio.Io (Eio.Net.E (Connection_reset _), _) -> ()
  | Eio.Buf_read.Buffer_limit_exceeded | End_of_file | Bad_body -> ()

let run ~clock ?(limits = default_limits) ?(body_mode = fun _ -> Buffered)
    ?(peer_key = fun _ -> None) ?stop ~on_error socket handler =
  let pool =
    {
      total = 0;
      freed = Eio.Condition.create ();
      unproven = Hashtbl.create 64;
      order = Queue.create ();
      per_peer = Hashtbl.create 64;
      next_id = 0;
    }
  in
  let unproven_cap = max 1 (limits.max_connections - limits.reserved) in
  let admit flow peer =
    let key = peer_key peer in
    match key with
    | Some k when peer_count pool k >= limits.max_unproven_per_peer ->
        (* closed at once, without a response *)
        ()
    | Some _ | None ->
        if Hashtbl.length pool.unproven >= unproven_cap then evict_oldest pool;
        compact pool;
        let id = pool.next_id in
        pool.next_id <- id + 1;
        let connection =
          {
            Connection.socket =
              (flow :> [ `Generic ] Eio.Net.stream_socket_ty Eio.Resource.t);
            dropped = false;
            proven = false;
            on_promote = (fun () -> leave_unproven pool id);
          }
        in
        Hashtbl.replace pool.unproven id (connection, key);
        Option.iter
          (fun k -> Hashtbl.replace pool.per_peer k (peer_count pool k + 1))
          key;
        Queue.add id pool.order;
        Fun.protect
          ~finally:(fun () -> leave_unproven pool id)
          (fun () ->
            serve_socket ~clock ~limits ~body_mode handler flow peer connection)
  in
  Eio.Switch.run @@ fun sw ->
  let rec accept () =
    while pool.total >= limits.max_connections do
      Eio.Condition.await_no_mutex pool.freed
    done;
    pool.total <- pool.total + 1;
    (match
       Eio.Net.accept_fork ~sw socket ~on_error (fun flow peer ->
           Fun.protect
             ~finally:(fun () ->
               pool.total <- pool.total - 1;
               Eio.Condition.broadcast pool.freed)
             (fun () -> admit flow peer))
     with
    | () -> ()
    | exception e ->
        (* the accept failed: no connection was forked *)
        pool.total <- pool.total - 1;
        raise e);
    accept ()
  in
  match stop with
  | None -> accept ()
  | Some stop -> Eio.Fiber.first (fun () -> Eio.Promise.await stop) accept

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
