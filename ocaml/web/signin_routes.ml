(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = {
  fs : Eio.Fs.dir_ty Eio.Path.t;
  static : Static_policy.root;
  token : Master_token.t;
  generation : Legacy_owner.Generation_cache.t;
  owner : Legacy_owner.t;
  proxy_trust : Origin.proxy_trust;
  delay : unit -> unit;
  after_revocation : unit -> unit;
}

let create ~fs ~delay ~after_revocation ~conf_dir ~proxy_trust static =
  match Front_auth.read_token (Filename.concat conf_dir "token") with
  | Error _ as e -> e
  | Ok token ->
      let generation =
        Legacy_owner.Generation_cache.create
          ~warn:(fun m -> prerr_endline ("mesh-web: " ^ m))
          (Filename.concat conf_dir Mesh_generation.file_name)
      in
      Ok
        {
          fs = (fs :> Eio.Fs.dir_ty Eio.Path.t);
          static;
          token;
          generation;
          owner = Legacy_owner.create token generation;
          proxy_trust;
          delay;
          after_revocation;
        }

(* ------------------------------------------------------------ the form *)

(* the application's client_max_size (server.BODY_MAX) *)
let body_max = 1024 * 1024

type charset = Utf_8 | Ascii | Latin_1

(* codecs.lookup: lower case, every run of characters other than letters,
   digits and '.' read as one '_', then the alias table (the names of the
   three codecs ported here) *)
let charset_of_name name =
  let b = Buffer.create (String.length name) in
  let pending = ref false in
  String.iter
    (fun c ->
      match Char.lowercase_ascii c with
      | ('a' .. 'z' | '0' .. '9' | '.') as c ->
          if !pending && Buffer.length b > 0 then Buffer.add_char b '_';
          pending := false;
          Buffer.add_char b c
      | _ -> pending := true)
    name;
  let norm = Buffer.contents b in
  let norm' = String.map (fun c -> if c = '.' then '_' else c) norm in
  let is l = List.mem norm l || List.mem norm' l in
  if is [ "utf_8"; "utf8"; "u8"; "utf"; "cp65001"; "utf8_ucs2"; "utf8_ucs4" ]
  then Some Utf_8
  else if
    is
      [
        "ascii"; "us_ascii"; "646"; "ansi_x3_4_1968"; "ansi_x3_4_1986";
        "cp367"; "csascii"; "ibm367"; "iso646_us"; "iso_646_irv_1991";
        "iso_ir_6"; "us";
      ]
  then Some Ascii
  else if
    is
      [
        "latin_1"; "latin1"; "latin"; "l1"; "8859"; "cp819"; "csisolatin1";
        "ibm819"; "iso8859"; "iso8859_1"; "iso_8859_1"; "iso_8859_1_1987";
        "iso_ir_100";
      ]
  then Some Latin_1
  else None

(* parse_content_type: the media type in lower case (the part before the
   first ';', blanks around removed) and the first charset parameter *)
let media content_type =
  match content_type with
  | None -> ("application/octet-stream", None)
  | Some raw ->
      let n = String.length raw in
      let semi = Option.value (String.index_opt raw ';') ~default:n in
      let main = String.lowercase_ascii (String.trim (String.sub raw 0 semi)) in
      (* the parameters as the email parser reads them: a quoted value ends
         at its closing quote (or the end), backslash escapes read; a bare
         value ends at a blank or a special character; the rest up to the
         next ';' outside quotes is dropped *)
      let is_blank c = c = ' ' || c = '\t' in
      let special c = String.contains "()<>@,;:\\\"/[]?=" c in
      let rec skip_blanks i = if i < n && is_blank raw.[i] then skip_blanks (i + 1) else i in
      let rec to_semi i quoted =
        if i >= n then n
        else
          match raw.[i] with
          | ';' when not quoted -> i
          | '"' -> to_semi (i + 1) (not quoted)
          | '\\' when quoted -> to_semi (i + 2) quoted
          | _ -> to_semi (i + 1) quoted
      in
      let quoted i =
        let b = Buffer.create 16 in
        let rec go i =
          if i >= n then i
          else
            match raw.[i] with
            | '"' -> i + 1
            | '\\' when i + 1 < n ->
                Buffer.add_char b raw.[i + 1];
                go (i + 2)
            | c ->
                Buffer.add_char b c;
                go (i + 1)
        in
        let stop = go i in
        (Buffer.contents b, stop)
      in
      let bare i =
        let rec go j = if j < n && not (is_blank raw.[j] || special raw.[j]) then go (j + 1) else j in
        let j = go i in
        (String.sub raw i (j - i), j)
      in
      let rec params i acc =
        if i >= n then List.rev acc
        else
          let i = skip_blanks (i + 1) in
          let rec key_end j = if j < n && raw.[j] <> '=' && raw.[j] <> ';' then key_end (j + 1) else j in
          let k = key_end i in
          let key = String.lowercase_ascii (String.trim (String.sub raw i (k - i))) in
          if k < n && raw.[k] = '=' then
            let v = skip_blanks (k + 1) in
            let value, stop = if v < n && raw.[v] = '"' then quoted (v + 1) else bare v in
            params (to_semi stop false) ((key, value) :: acc)
          else params k ((key, "") :: acc)
      in
      (main, List.assoc_opt "charset" (params semi []))

let reads_body ~content_type =
  fst (media content_type) = "application/x-www-form-urlencoded"

(* bytes.decode(charset) (strict): the text as UTF-8, or None *)
let decode_strict charset raw =
  match charset with
  | Utf_8 -> if String.is_valid_utf_8 raw then Some raw else None
  | Ascii -> if String.for_all (fun c -> Char.code c < 0x80) raw then Some raw else None
  | Latin_1 ->
      let b = Buffer.create (String.length raw) in
      String.iter (fun c -> Buffer.add_utf_8_uchar b (Uchar.of_int (Char.code c))) raw;
      Some (Buffer.contents b)

(* bytes.decode(charset, "replace") *)
let decode_replace charset raw =
  match charset with
  | Utf_8 ->
      let n = String.length raw in
      let b = Buffer.create n in
      let rec go i =
        if i < n then (
          let d = String.get_utf_8_uchar raw i in
          Buffer.add_utf_8_uchar b (Uchar.utf_decode_uchar d);
          go (i + Uchar.utf_decode_length d))
      in
      go 0;
      Buffer.contents b
  | Ascii ->
      String.concat ""
        (List.init (String.length raw) (fun i ->
             if Char.code raw.[i] < 0x80 then String.make 1 raw.[i]
             else "\xef\xbf\xbd"))
  | Latin_1 -> Option.get (decode_strict Latin_1 raw)

let hex = function
  | '0' .. '9' as c -> Some (Char.code c - 48)
  | 'a' .. 'f' as c -> Some (Char.code c - 87)
  | 'A' .. 'F' as c -> Some (Char.code c - 55)
  | _ -> None

(* urllib.parse.unquote(text.replace("+", " "), charset, "replace"): each
   run of ASCII characters is unescaped to bytes and decoded, the other
   characters are kept *)
let unquote_plus charset text =
  let text = String.map (fun c -> if c = '+' then ' ' else c) text in
  let n = String.length text in
  let out = Buffer.create n in
  let run = Buffer.create n in
  let flush () =
    if Buffer.length run > 0 then (
      Buffer.add_string out (decode_replace charset (Buffer.contents run));
      Buffer.clear run)
  in
  let rec go i =
    if i < n then
      let c = text.[i] in
      if Char.code c >= 0x80 then (
        flush ();
        Buffer.add_char out c;
        go (i + 1))
      else if c = '%' && i + 2 < n then
        match (hex text.[i + 1], hex text.[i + 2]) with
        | Some h, Some l ->
            Buffer.add_char run (Char.chr ((h lsl 4) lor l));
            go (i + 3)
        | _ ->
            Buffer.add_char run '%';
            go (i + 1)
      else (
        Buffer.add_char run c;
        go (i + 1))
  in
  go 0;
  flush ();
  Buffer.contents out

type form = Token of string option | Undecodable

(* bytes.rstrip() *)
let rstrip s =
  let rec last i =
    if i > 0 && String.contains " \t\n\r\x0b\x0c" s.[i - 1] then last (i - 1)
    else i
  in
  String.sub s 0 (last (String.length s))

let form_of_body ~content_type body =
  let main, charset = media content_type in
  if main <> "application/x-www-form-urlencoded" || body = "" then Token None
  else
    let charset =
      match charset with
      | None | Some "" -> Some Utf_8
      | Some name -> charset_of_name name
    in
    match charset with
    | None -> Undecodable
    | Some charset -> (
        match decode_strict charset (rstrip body) with
        | None -> Undecodable
        | Some text ->
            (* parse_qsl(keep_blank_values=True): the first token wins *)
            Token
              (List.find_map
                 (fun piece ->
                   if piece = "" then None
                   else
                     let name, value =
                       match String.index_opt piece '=' with
                       | Some j ->
                           ( String.sub piece 0 j,
                             String.sub piece (j + 1)
                               (String.length piece - j - 1) )
                       | None -> (piece, "")
                     in
                     if unquote_plus charset name = "token" then
                       Some (unquote_plus charset value)
                     else None)
                 (String.split_on_char '&' text)))

(* ------------------------------------------------------------ replies *)

(* public_origin(request)[0] == "https"; a repeated forwarded field read as
   its first value, as headers.get *)
let https t (ctx : Route_handler.context) view =
  match Origin.public_origin t.proxy_trust view with
  | Ok (Request_view.Https, _) -> true
  | Ok (Request_view.Http, _) -> false
  | Error `Ambiguous -> (
      let host = Request_view.host view in
      let forwarded_host = Py_request.header_first ctx.request "x-forwarded-host"
      and forwarded_proto =
        Py_request.header_first ctx.request "x-forwarded-proto"
      in
      let forwarded_https =
        match forwarded_proto with
        | Some "https" -> true
        | Some "http" -> false
        | Some _ | None -> Request_view.scheme view = Request_view.Https
      in
      match Request_view.peer view with
      | Request_view.Remote | Request_view.Unix_socket ->
          Request_view.scheme view = Request_view.Https
      | Request_view.Loopback -> (
          match t.proxy_trust with
          | Origin.Trust_forwarded_host -> forwarded_https
          | Origin.Keep_host_proxies_only -> (
              match forwarded_host with
              | Some h when String.equal h host -> forwarded_https
              | Some _ | None -> Request_view.scheme view = Request_view.Https)))

let found ~location cookies =
  Json_api.respond
    ~extra:(("Location", location) :: List.map (fun c -> ("Set-Cookie", c)) cookies)
    (Json_api.text 302 "302: Found")

let internal_error (ctx : Route_handler.context) =
  Json_api.respond (Json_api.error ~request:ctx.request Json_api.Internal_server_error)

(* the candidate equals the master token: the cookie, or aiohttp's 500 when
   the generation cannot be read (set_cookie's cookie_value() raises) *)
let signed_in t ctx view candidate =
  let scheme = if https t ctx view then Request_view.Https else Request_view.Http in
  match Legacy_owner.sign_in t.owner ~scheme candidate with
  | Ok cookies -> found ~location:"/" cookies
  | Error `Refused ->
      prerr_endline "mesh-web: login: the cookie generation cannot be read";
      internal_error ctx

let page t (ctx : Route_handler.context) =
  Static_files.file_response ~fs:t.fs ctx.request
    ~csp:[ ("Content-Security-Policy", Static_policy.login_csp) ]
    (Filename.concat (Static_policy.root_path t.static) "login.html")

(* login_page *)
let login_page t (proof : Auth.unauthenticated Auth.request)
    (ctx : Route_handler.context) =
  match Py_request.query_get (Py_request.query ctx.request) "token" with
  | None -> page t ctx
  | Some candidate ->
      if Master_token.matches t.token candidate then
        signed_in t ctx (Auth.view proof) candidate
      else (
        t.delay ();
        page t ctx)

(* login_post *)
let login_post t (proof : Auth.unauthenticated Auth.request)
    (ctx : Route_handler.context) =
  let content_type = Py_request.header_first ctx.request "content-type" in
  let body =
    if not (reads_body ~content_type) then Ok ""
    else
      match Json_api.read_body ~cap:body_max ctx.body with
      | Error `Unreadable -> Error `Unreadable
      | Ok body when Json_api.over ~cap:body_max body -> Error `Too_large
      | Ok body -> Ok body.Json_api.bytes
  in
  match body with
  | Error `Unreadable -> Json_api.unreadable
  | Error `Too_large ->
      Json_api.respond
        (Json_api.error ~request:ctx.request
           (Json_api.Entity_too_large { max_size = body_max }))
  | Ok body -> (
      match form_of_body ~content_type body with
      | Undecodable -> internal_error ctx
      | Token candidate ->
          let candidate = Option.value candidate ~default:"" in
          if Master_token.matches t.token candidate then
            signed_in t ctx (Auth.view proof) candidate
          else (
            t.delay ();
            found ~location:"/login?bad=1" []))

let ok_json body extra =
  Json_api.respond ~extra (Json_api.json_response 200 body)

let cleared = List.map (fun c -> ("Set-Cookie", c)) Legacy_owner.sign_out_cookies

(* api_logout *)
let logout (_ : Auth.owner Auth.request) (_ : Route_handler.context) =
  ok_json {|{"ok": true}|} cleared

(* api_logout_all *)
let logout_all t (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  match Legacy_owner.Generation_cache.bump t.generation with
  | Error message ->
      prerr_endline ("mesh-web: logout-all: " ^ message);
      internal_error ctx
  | Ok generation ->
      t.after_revocation ();
      ok_json
        (Printf.sprintf {|{"ok": true, "generation": %d}|}
           (generation :> int))
        cleared

let routes t =
  Route_handler.
    [
      Native (Route_registry.get_login, login_page t);
      Native (Route_registry.post_login, login_post t);
      Native (Route_registry.post_api_logout, logout);
      Native (Route_registry.post_api_logout_all, logout_all t);
    ]
