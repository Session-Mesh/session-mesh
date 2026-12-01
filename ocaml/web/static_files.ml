(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* ------------------------------------------------------------ the type *)

(* os.path.splitext *)
let splitext p =
  let n = String.length p in
  let sep = match String.rindex_opt p '/' with Some i -> i | None -> -1 in
  match String.rindex_opt p '.' with
  | Some dot when dot > sep ->
      let rec named i = i < dot && (p.[i] <> '.' || named (i + 1)) in
      if named (sep + 1) then (String.sub p 0 dot, String.sub p dot (n - dot))
      else (p, "")
  | Some _ | None -> (p, "")

let types = Hashtbl.of_seq (List.to_seq Mime_table.types)

let content_type path =
  let rec unsuffix (base, ext) =
    match List.assoc_opt (String.lowercase_ascii ext) Mime_table.suffix_map with
    | Some longer -> unsuffix (splitext (base ^ longer))
    | None -> ext
  in
  let ext = String.lowercase_ascii (unsuffix (splitext path)) in
  Option.value (Hashtbl.find_opt types ext) ~default:"application/octet-stream"

(* ----------------------------------------------------------- the range *)

type range = Whole | From of int * int option | Tail of int | Unsatisfiable

let digits s = String.for_all (function '0' .. '9' -> true | _ -> false) s

(* Python's int: no bound; beyond OCaml's, the largest int, which every
   comparison with a file size then treats alike. *)
let big_int s =
  if s = "" then None
  else
    (* the length that counts is that of the value: leading zeroes dropped *)
    let n = String.length s in
    let rec first i = if i < n - 1 && s.[i] = '0' then first (i + 1) else i in
    let start = first 0 in
    let s = String.sub s start (n - start) in
    if String.length s > 18 then Some max_int else Some (int_of_string s)

let parse_range = function
  | None -> Whole
  | Some header -> (
      let prefix = "bytes=" in
      let p = String.length prefix in
      if String.length header < p || String.sub header 0 p <> prefix then
        Unsatisfiable
      else
        let spec = String.sub header p (String.length header - p) in
        match String.split_on_char '-' spec with
        | [ a; b ] when digits a && digits b -> (
            match (big_int a, big_int b) with
            | None, None -> Unsatisfiable
            | None, Some 0 -> From (0, None)
            | None, Some n -> Tail n
            | Some s, None -> From (s, None)
            | Some s, Some e ->
                (* end inclusive in the header, exclusive in the slice *)
                let e = if e = max_int then e else e + 1 in
                if s >= e then Unsatisfiable else From (s, Some e))
        | _ -> Unsatisfiable)

(* ------------------------------------------------------------ the dates *)

let months =
  [
    "jan";
    "feb";
    "mar";
    "apr";
    "may";
    "jun";
    "jul";
    "aug";
    "sep";
    "oct";
    "nov";
    "dec";
  ]

let month_of s =
  let rec find i = function
    | [] -> None
    | m :: rest ->
        if m = String.lowercase_ascii s then Some i else find (i + 1) rest
  in
  find 1 months

(* days from 1970-01-01 to y-m-d, proleptic Gregorian *)
let days_from_civil y m d =
  let y = if m <= 2 then y - 1 else y in
  let era = (if y >= 0 then y else y - 399) / 400 in
  let yoe = y - (era * 400) in
  let mp = (m + 9) mod 12 in
  let doy = (((153 * mp) + 2) / 5) + d - 1 in
  let doe = (yoe * 365) + (yoe / 4) - (yoe / 100) + doy in
  (era * 146097) + doe - 719468

let leap y = (y mod 4 = 0 && y mod 100 <> 0) || y mod 400 = 0

let days_in y m =
  match m with 2 -> if leap y then 29 else 28 | 4 | 6 | 9 | 11 -> 30 | _ -> 31

let int_of s =
  if s <> "" && digits s && String.length s <= 4 then Some (int_of_string s)
  else None

let clock s =
  match String.split_on_char ':' s with
  | [ h; m; sec ] -> (
      match (int_of h, int_of m, int_of sec) with
      | Some h, Some m, Some sec when h < 24 && m < 60 && sec < 60 ->
          Some (h, m, sec)
      | _ -> None)
  | _ -> None

let year_of s =
  match int_of s with
  | Some y when String.length s <= 2 ->
      Some (if y > 68 then y + 1900 else y + 2000)
  | Some y -> Some y
  | None -> None

let epoch y m d (h, mi, s) =
  if y < 1 || y > 9999 || m < 1 || m > 12 || d < 1 || d > days_in y m then None
  else Some ((days_from_civil y m d * 86400) + (h * 3600) + (mi * 60) + s)

let parse_http_date text =
  let words =
    String.split_on_char ' '
      (String.map (fun c -> if c = ',' then ' ' else c) text)
    |> List.filter (( <> ) "")
  in
  let drop_day = function
    | w :: rest
      when String.length w >= 3 && month_of w = None && int_of w = None ->
        rest
    | ws -> ws
  in
  match drop_day words with
  (* IMF-fixdate: 06 Nov 1994 08:49:37 GMT *)
  | d :: mon :: y :: t :: _ when int_of d <> None && month_of mon <> None -> (
      match (int_of d, month_of mon, year_of y, clock t) with
      | Some d, Some m, Some y, Some t -> epoch y m d t
      | _ -> None)
  (* RFC 850: 06-Nov-94 08:49:37 GMT *)
  | dmy :: t :: _ when String.contains dmy '-' -> (
      match String.split_on_char '-' dmy with
      | [ d; mon; y ] -> (
          match (int_of d, month_of mon, year_of y, clock t) with
          | Some d, Some m, Some y, Some t -> epoch y m d t
          | _ -> None)
      | _ -> None)
  (* asctime: Nov  6 08:49:37 1994 *)
  | mon :: d :: t :: y :: _ when month_of mon <> None -> (
      match (month_of mon, int_of d, clock t, year_of y) with
      | Some m, Some d, Some t, Some y -> epoch y m d t
      | _ -> None)
  | _ -> None

let day_names = [| "Thu"; "Fri"; "Sat"; "Sun"; "Mon"; "Tue"; "Wed" |]

let http_date seconds =
  let tm = Unix.gmtime (float_of_int seconds) in
  let days =
    (seconds / 86400) - if seconds < 0 && seconds mod 86400 <> 0 then 1 else 0
  in
  Printf.sprintf "%s, %02d %s %04d %02d:%02d:%02d GMT"
    day_names.(((days mod 7) + 7) mod 7)
    tm.Unix.tm_mday
    (String.capitalize_ascii (List.nth months tm.Unix.tm_mon))
    (tm.Unix.tm_year + 1900) tm.Unix.tm_hour tm.Unix.tm_min tm.Unix.tm_sec

(* ------------------------------------------------------------ the etags *)

type etag = { weak : bool; value : string }

let etag_char c = c = '!' || (c >= '\x23' && c <= '\x7e') || c >= '\x80'

let is_space c =
  c = ' ' || c = '\t' || c = '\n' || c = '\r' || c = '\x0b' || c = '\x0c'

(* request._etag_values: LIST_QUOTED_ETAG_RE.finditer, up to the first
   garbage. *)
let etag_values header =
  if header = "*" then [ { weak = false; value = "*" } ]
  else
    let n = String.length header in
    let rec quoted i acc =
      if i >= n then List.rev acc
      else
        let weak, j =
          if i + 1 < n && header.[i] = 'W' && header.[i + 1] = '/' then
            (true, i + 2)
          else (false, i)
        in
        if j >= n || header.[j] <> '"' then List.rev acc
        else
          let k = ref (j + 1) in
          while !k < n && etag_char header.[!k] do
            incr k
          done;
          if !k = j + 1 || !k >= n || header.[!k] <> '"' then List.rev acc
          else
            let value = String.sub header (j + 1) (!k - j - 1) in
            (* then blanks, a comma and blanks, or the end *)
            let after = !k + 1 in
            let s = ref after in
            while !s < n && is_space header.[!s] do
              incr s
            done;
            if after = n then List.rev ({ weak; value } :: acc)
            else if !s < n && header.[!s] = ',' then (
              let t = ref (!s + 1) in
              while !t < n && is_space header.[!t] do
                incr t
              done;
              quoted !t ({ weak; value } :: acc))
            else List.rev acc
    in
    quoted 0 []

let etag_match value etags ~weak =
  match etags with
  | [ { value = "*"; _ } ] -> true
  | _ -> List.exists (fun e -> e.value = value && (weak || not e.weak)) etags

(* -------------------------------------------------------------- answers *)

let reason = function
  | 200 -> "OK"
  | 206 -> "Partial Content"
  | 304 -> "Not Modified"
  | 403 -> "Forbidden"
  | 404 -> "Not Found"
  | 412 -> "Precondition Failed"
  | 416 -> "Range Not Satisfiable"
  | _ -> ""

type body =
  | No_length  (** 304: no Content-Length, no body *)
  | Text of string  (** with its Content-Length *)
  | Empty_chunked  (** aiohttp's empty StreamResponse *)
  | File of { file : Eio.File.ro_ty Eio.Resource.t; offset : int; count : int }
  | Descriptor of { fd : Unix.file_descr; offset : int; count : int }

let piece = 64 * 1024

(* The response, written by the function a [`Stream] runs. *)
let write (request : Http.Request.t) status fields body _input output :
    Ws_http.stream_end =
  (fun () ->
    let keep_alive = Http.Request.is_keep_alive request in
    let http_1_1 = Http.Request.version request = `HTTP_1_1 in
    let head_only = Http.Request.meth request = `HEAD in
    let framing, keep_alive =
      match body with
      | No_length -> ([], keep_alive)
      | Text s ->
          ([ ("Content-Length", string_of_int (String.length s)) ], keep_alive)
      | File { count; _ } | Descriptor { count; _ } ->
          ([ ("Content-Length", string_of_int count) ], keep_alive)
      (* aiohttp's default type, and its framing, only with a body to send *)
      | Empty_chunked ->
          if head_only then ([], keep_alive)
          else
            let typed =
              List.exists
                (fun (n, _) -> String.lowercase_ascii n = "content-type")
                fields
            in
            let default_type =
              if typed then [] else [ ("Content-Type", "application/octet-stream") ]
            in
            if http_1_1 then
              (default_type @ [ ("Transfer-Encoding", "chunked") ], keep_alive)
            else (default_type, false)
    in
    let fields =
      fields @ framing
      @ [ ("Connection", if keep_alive then "keep-alive" else "close") ]
    in
    Eio.Buf_write.string output
      (Printf.sprintf "HTTP/1.1 %d %s\r\n" status (reason status));
    List.iter
      (fun (n, v) -> Eio.Buf_write.string output (n ^ ": " ^ v ^ "\r\n"))
      fields;
    Eio.Buf_write.string output "\r\n";
    Eio.Buf_write.flush output;
    (if not head_only then
       match body with
       | No_length -> ()
       | Text s -> Eio.Buf_write.string output s
       | Empty_chunked ->
           if http_1_1 then Eio.Buf_write.string output "0\r\n\r\n"
       | File { file; offset; count } ->
           Eio.File.seek file (Optint.Int63.of_int offset) `Set |> ignore;
           let buf = Cstruct.create piece in
           let rec copy left =
             if left > 0 then
               match
                 Eio.Flow.single_read file (Cstruct.sub buf 0 (min piece left))
               with
               | n ->
                   Eio.Buf_write.cstruct output (Cstruct.sub buf 0 n);
                   Eio.Buf_write.flush output;
                   copy (left - n)
               | exception End_of_file -> raise Exit
           in
           copy count
       | Descriptor { fd; offset; count } ->
           (* from the response's offset, as aiohttp's sendfile: whatever was
              read from the descriptor before *)
           ignore (Unix.lseek fd offset Unix.SEEK_SET : int);
           let buf = Bytes.create piece in
           let rec copy left =
             if left > 0 then
               match Unix.read fd buf 0 (min piece left) with
               | 0 -> raise Exit
               | n ->
                   Eio.Buf_write.bytes output ~off:0 ~len:n buf;
                   Eio.Buf_write.flush output;
                   copy (left - n)
           in
           copy count);
    Eio.Buf_write.flush output;
    if keep_alive then `Reusable else `Close)
    ()

let answer request status fields body : Ws_http.response_action =
  `Stream (write request status fields body)

let text_refusal request ~csp status =
  answer request status
    ([ ("Content-Type", "text/plain; charset=utf-8") ] @ csp)
    (Text (Printf.sprintf "%d: %s" status (reason status)))

let empty request ~csp status = answer request status csp Empty_chunked

(* ------------------------------------------------------------ the file *)

let first headers name =
  match Http.Header.get_multi headers name with v :: _ -> Some v | [] -> None

let etag_text (st : File_stat.t) =
  Printf.sprintf "%x-%x" (File_stat.mtime_ns st) st.size

(* math.ceil(st_mtime) *)
let last_modified (st : File_stat.t) =
  http_date (st.mtime_sec + if st.mtime_nsec > 0 then 1 else 0)

(* PermissionError is 403; any other OSError 404 *)
let errno_status (e : Unix.error) =
  if e = Unix.EACCES || e = Unix.EPERM then 403 else 404

let file_response ~fs request ~csp path =
  let headers = Http.Request.headers request in
  let accept =
    String.lowercase_ascii
      (Option.value (first headers "accept-encoding") ~default:"")
  in
  let contains s sub =
    let n = String.length s and m = String.length sub in
    let rec at i = i + m <= n && (String.sub s i m = sub || at (i + 1)) in
    at 0
  in
  let compressed =
    List.find_map
      (fun (ext, encoding) ->
        if not (contains accept encoding) then None
        else
          match File_stat.lstat (path ^ ext) with
          | { kind = File_stat.Regular; _ } as st ->
              Some (path ^ ext, st, encoding)
          | { kind = File_stat.Directory | File_stat.Other; _ } -> None
          | exception Unix.Unix_error _ -> None)
      [ (".br", "br"); (".gz", "gzip") ]
  in
  let chosen =
    match compressed with
    | Some (p, st, e) -> Ok (p, st, Some e)
    | None -> (
        match File_stat.stat path with
        | { kind = File_stat.Regular; _ } as st -> Ok (path, st, None)
        | { kind = File_stat.Directory | File_stat.Other; _ } -> Error 403
        | exception Unix.Unix_error (e, _, _) -> Error (errno_status e))
  in
  match chosen with
  | Error status -> empty request ~csp status
  | Ok (file_path, st, encoding) ->
      let etag = etag_text st in
      let date name = Option.bind (first headers name) parse_http_date in
      let if_match =
        match first headers "if-match" with
        | None | Some "" -> None
        | Some v -> Some (etag_values v)
      in
      let if_none_match =
        match first headers "if-none-match" with
        | None | Some "" -> None
        | Some v -> Some (etag_values v)
      in
      let precondition_failed =
        (match if_match with
          | Some e -> not (etag_match etag e ~weak:false)
          | None -> false)
        || if_match = None
           &&
           match date "if-unmodified-since" with
           | Some t -> File_stat.mtime_after st t
           | None -> false
      in
      let not_modified =
        (match if_none_match with
          | Some e -> etag_match etag e ~weak:true
          | None -> false)
        || if_none_match = None
           &&
           match date "if-modified-since" with
           | Some t -> not (File_stat.mtime_after st t)
           | None -> false
      in
      if precondition_failed then answer request 412 csp (Text "")
      else if not_modified then
        answer request 304
          ([ ("Etag", "\"" ^ etag ^ "\""); ("Last-Modified", last_modified st) ]
          @ csp)
          No_length
      else
        (* opened where the body is written, so it stays open until then *)
        `Stream
          (fun input output ->
            let run = function
              | `Stream w -> w input output
              | `Response _ | `Expert _ -> `Close
            in
            Eio.Switch.run @@ fun sw ->
            match Eio.Path.open_in ~sw Eio.Path.(fs / file_path) with
            | exception Eio.Io (Eio.Fs.E (Eio.Fs.Permission_denied _), _) ->
                run (empty request ~csp 403)
            | exception Eio.Io _ -> run (empty request ~csp 404)
            | file -> (
                let st =
                  match Eio_unix.Resource.fd_opt file with
                  | Some fd -> (
                      try Eio_unix.Fd.use_exn "fstat" fd File_stat.fstat
                      with Unix.Unix_error _ -> st)
                  | None -> st
                in
                let size = st.size in
                let range =
                  match date "if-range" with
                  | Some t when File_stat.mtime_after st t -> Whole
                  | Some _ | None -> parse_range (first headers "range")
                in
                let partial =
                  match range with
                  | Whole -> Ok None
                  | Unsatisfiable -> Error ()
                  | Tail n ->
                      let start = max 0 (size - n) in
                      if start >= size then Error ()
                      else Ok (Some (start, size - start))
                  | From (s, e) ->
                      let stop =
                        match e with Some e -> min e size | None -> size
                      in
                      if s >= size then Error () else Ok (Some (s, stop - s))
                in
                match partial with
                | Error () ->
                    run
                    @@ answer request 416
                         ([
                            ("Content-Range", Printf.sprintf "bytes */%d" size);
                          ]
                         @ csp)
                         Empty_chunked
                | Ok slice ->
                    let status, offset, count =
                      match slice with
                      | None -> (200, 0, size)
                      | Some (start, count) -> (206, start, count)
                    in
                    let fields =
                      (if List.mem_assoc "Content-Type" csp then []
                       else [ ("Content-Type", content_type path) ])
                      @ (match encoding with
                        | Some e ->
                            [
                              ("Content-Encoding", e);
                              ("Vary", "Accept-Encoding");
                            ]
                        | None -> [])
                      @ [
                          ("Etag", "\"" ^ etag_text st ^ "\"");
                          ("Last-Modified", last_modified st);
                          ("Accept-Ranges", "bytes");
                        ]
                      @ (if status = 206 then
                           [
                             ( "Content-Range",
                               Printf.sprintf "bytes %d-%d/%d" offset
                                 (offset + count - 1)
                                 size );
                           ]
                         else [])
                      @ csp
                    in
                    write request status fields
                      (File { file; offset; count })
                      input output))

(* [_DescriptorResponse] of view.py: aiohttp's [FileResponse] on the open
   descriptor ([/proc/self/fd/N]), with the caller's fields ([Content-Type]
   among them) on every answer and no [.br] or [.gz] sibling. The descriptor
   is closed once the answer is written, or at once when nothing of it is
   sent. *)
let descriptor_response request ~fields fd =
  let close () = try Unix.close fd with Unix.Unix_error _ -> () in
  let closing action : Ws_http.response_action =
    match action with
    | `Stream w ->
        `Stream (fun input output -> Fun.protect ~finally:close (fun () -> w input output))
    | other ->
        close ();
        other
  in
  let headers = Http.Request.headers request in
  closing
  @@
  match File_stat.fstat fd with
  | exception Unix.Unix_error (e, _, _) -> empty request ~csp:fields (errno_status e)
  | { kind = File_stat.Directory | File_stat.Other; _ } -> empty request ~csp:fields 403
  | { kind = File_stat.Regular; _ } as st -> (
      let etag = etag_text st in
      let date name = Option.bind (first headers name) parse_http_date in
      let tags name =
        match first headers name with None | Some "" -> None | Some v -> Some (etag_values v)
      in
      let if_match = tags "if-match" and if_none_match = tags "if-none-match" in
      let precondition_failed =
        (match if_match with Some e -> not (etag_match etag e ~weak:false) | None -> false)
        || if_match = None
           && match date "if-unmodified-since" with Some t -> File_stat.mtime_after st t | None -> false
      in
      let not_modified =
        (match if_none_match with Some e -> etag_match etag e ~weak:true | None -> false)
        || if_none_match = None
           && match date "if-modified-since" with Some t -> not (File_stat.mtime_after st t) | None -> false
      in
      if precondition_failed then answer request 412 fields (Text "")
      else if not_modified then
        answer request 304
          (fields @ [ ("Etag", "\"" ^ etag ^ "\""); ("Last-Modified", last_modified st) ])
          No_length
      else
        let size = st.size in
        let range =
          match date "if-range" with
          | Some t when File_stat.mtime_after st t -> Whole
          | Some _ | None -> parse_range (first headers "range")
        in
        let partial =
          match range with
          | Whole -> Ok None
          | Unsatisfiable -> Error ()
          | Tail n ->
              let start = max 0 (size - n) in
              if start >= size then Error () else Ok (Some (start, size - start))
          | From (s, e) ->
              let stop = match e with Some e -> min e size | None -> size in
              if s >= size then Error () else Ok (Some (s, stop - s))
        in
        match partial with
        | Error () ->
            answer request 416
              (fields @ [ ("Content-Range", Printf.sprintf "bytes */%d" size) ])
              Empty_chunked
        | Ok slice ->
            let status, offset, count =
              match slice with None -> (200, 0, size) | Some (start, count) -> (206, start, count)
            in
            let fields =
              fields
              @ [
                  ("Etag", "\"" ^ etag ^ "\"");
                  ("Last-Modified", last_modified st);
                  ("Accept-Ranges", "bytes");
                ]
              @
              if status = 206 then
                [ ("Content-Range", Printf.sprintf "bytes %d-%d/%d" offset (offset + count - 1) size) ]
              else []
            in
            answer request status fields (Descriptor { fd; offset; count }))

(* ------------------------------------------------------------ the route *)

(* pathlib's reading of a relative name: empty and "." segments dropped. *)
let pathlib_segments name =
  String.split_on_char '/' name |> List.filter (fun s -> s <> "" && s <> ".")

(* posixpath.realpath(strict=False) of [base] (already resolved) joined with
   [segments]: each name that resolves is resolved, a symbolic link that does
   not is followed through its target, any other name is kept as written;
   ".." goes up from what was resolved so far. Links are followed at most 40
   times; beyond, the rest is kept as written (the file's own stat then
   fails). *)
let lenient_realpath base segments =
  let join dir name = if dir = "/" then "/" ^ name else dir ^ "/" ^ name in
  let split p = String.split_on_char '/' p in
  let rec walk ~links cur = function
    | [] -> cur
    | ("" | ".") :: rest -> walk ~links cur rest
    | ".." :: rest -> walk ~links (Filename.dirname cur) rest
    | name :: rest -> (
        let candidate = join cur name in
        match Unix.realpath candidate with
        | resolved -> walk ~links resolved rest
        | exception Unix.Unix_error _ -> (
            match Unix.readlink candidate with
            | target when links < 40 ->
                let from = if String.starts_with ~prefix:"/" target then "/" else cur in
                walk ~links:(links + 1) from (split target @ rest)
            | _ -> String.concat "/" (candidate :: rest)
            | exception Unix.Unix_error _ -> walk ~links candidate rest))
  in
  walk ~links:0 base segments

let serve ~fs ~root request ~path =
  let csp =
    match Static_policy.for_path root path with
    | Some policy -> [ ("Content-Security-Policy", policy) ]
    | None -> []
  in
  let prefix = "/static/" in
  let name =
    if String.length path >= String.length prefix then
      String.sub path (String.length prefix)
        (String.length path - String.length prefix)
    else ""
  in
  let dir = Static_policy.root_path root in
  if String.length name > 0 && name.[0] = '/' then text_refusal request ~csp 404
  else
    let joined = String.concat "/" (dir :: pathlib_segments name) in
    let inside p = p = dir || String.starts_with ~prefix:(dir ^ "/") p in
    match Unix.realpath joined with
    | resolved when not (inside resolved) -> text_refusal request ~csp 404
    | resolved -> (
        match File_stat.stat resolved with
        | { kind = File_stat.Directory; _ } -> text_refusal request ~csp 403
        | { kind = File_stat.Regular | File_stat.Other; _ }
        | (exception Unix.Unix_error _) ->
            file_response ~fs request ~csp resolved)
    | exception Unix.Unix_error _ -> (
        (* realpath(strict=False): what exists is resolved, the rest kept as
           named; the result is checked against the root as above, before any
           .br or .gz sibling is looked for. *)
        match lenient_realpath dir (pathlib_segments name) with
        | resolved when not (inside resolved) -> text_refusal request ~csp 404
        | resolved -> file_response ~fs request ~csp resolved)

type app_file = Service_worker | Manifest | Favicon

(* service_worker(), manifest() and the favicon's lambda: the file under
   STATIC and the headers given to FileResponse *)
let app_file_spec = function
  | Service_worker ->
      ( "sw.js",
        [
          ("Content-Type", "text/javascript; charset=utf-8");
          ("Cache-Control", "no-cache");
        ] )
  | Manifest ->
      ( "manifest.webmanifest",
        [
          ("Content-Type", "application/manifest+json");
          ("Cache-Control", "no-cache");
        ] )
  | Favicon -> ("favicon.svg", [])

let serve_app_file ~fs ~root request file =
  let name, fields = app_file_spec file in
  file_response ~fs request ~csp:fields
    (Filename.concat (Static_policy.root_path root) name)
