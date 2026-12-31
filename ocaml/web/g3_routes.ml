(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type files = {
  markdown_template : string;
  diff_template : string;
  code_template : string;
  history_bridge : string;
  monaco_version : string;
}

type t = {
  policy : View_policy.t;
  token : Master_token.t;
  accounts : View_accounts.t;
  static_dir : string;
  monaco : View_path.resolved View_path.t;
  files : (files, string) result;
  serve_file :
    Http.Request.t ->
    csp:(string * string) list ->
    string ->
    Ws_http.response_action;
  lock : Eio.Mutex.t;
}

let read_file path = In_channel.with_open_bin path In_channel.input_all

let read_files ~static_dir =
  let file name = Filename.concat static_dir name in
  match
    let loader =
      read_file (String.concat "/" [ static_dir; "vendor/monaco/vs/loader.js" ])
    in
    {
      markdown_template = read_file (file "markdown.html");
      diff_template = read_file (file "diff.html");
      code_template = read_file (file "code.html");
      history_bridge =
        "<script>" ^ read_file (file "mesh-frame-history.js") ^ "</script>";
      monaco_version = View_code.monaco_version ~loader_js:loader;
    }
  with
  | files -> Ok files
  | exception Sys_error message -> Error message

let accounts t = t.accounts

let create ~policy ~token ~accounts ~static_dir ~files ~fs =
  {
    policy;
    token;
    accounts;
    static_dir;
    monaco =
      View_path.realpath ~cwd:"/" (Filename.concat static_dir "vendor/monaco");
    files;
    serve_file =
      (fun request ~csp path ->
        Static_files.file_response ~fs request ~csp path);
    lock = Eio.Mutex.create ();
  }

let with_policy_traced _trace t f =
  (* An exception leaves the lock usable, and is raised once released. *)
  match
    (Eio.Mutex.use_rw ~protect:true t.lock (fun () ->
       (match
          (Eio_unix.run_in_systhread ~label:"view-policy" (fun () ->
             (f t.policy [@mesh.profile (_trace, "policy.execute")]))
           [@mesh.profile (_trace, "policy.worker")])
        with
        | v -> Ok v
        | exception e -> Error e)
       [@mesh.profile (_trace, "policy.lock_held")])
     [@mesh.profile (_trace, "policy.lock_total")])
  with
  | Ok v -> v
  | Error e -> raise e

let with_policy t f = with_policy_traced (None [@mesh.profile.trace]) t f

(* ------------------------------------------------------------ replies *)

let reason status = Http.Status.reason_phrase_of_code status

(* an HTTPException's body: its text, or aiohttp's "<status>: <reason>" *)
let exception_text status = function
  | Some text -> text
  | None -> Printf.sprintf "%d: %s" status (reason status)

(* what server.py lets escape (a symbolic link loop, an OSError): aiohttp's 500 *)
let internal request =
  Json_api.respond (Json_api.error ~request Json_api.Internal_server_error)

(* an HTTPException raised by a handler: text/plain, no other field; HEAD
   gets the head only *)
let refusal request status text =
  Static_files.answer request status
    [ ("Content-Type", "text/plain; charset=utf-8") ]
    (Static_files.Text (exception_text status text))

let policy_refusal request (e : View_policy.error) =
  match e with
  | View_policy.Server_error message ->
      prerr_endline ("mesh-web: view: " ^ message);
      internal request
  | Identity_unavailable | Outside_roots | Protected_document | Protected_folder
  | Read_denied | Forbidden | Not_found_at _ | Not_found_text | Not_found
  | Folder_not_found _ | Unreadable_name | Invalid_target | Web_page
  | Object_expected | Path_expected | Scope_not_recorded ->
      refusal request (View_policy.status e) (View_policy.text e)

let json_reply json =
  Json_api.respond (Json_api.json_response 200 (View_json.dumps json))

(* ------------------------------------------------------------ the body *)

(* aiohttp's client_max_size, which request.json() reads under *)
let body_max = 1024 * 1024

(* request.json(): the body read whole under the server's bound (413 over
   it); [None] where json.loads raises ValueError (not UTF-8, not JSON) *)
let read_json (ctx : Route_handler.context) k =
  match Json_api.read_body ~cap:body_max ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body when Json_api.over ~cap:body_max body ->
      Json_api.respond
        (Json_api.error ~request:ctx.request
           (Json_api.Entity_too_large { max_size = body_max }))
  | Ok body ->
      let json =
        match
          Mesh_jsonl_value.decode
            {
              Mesh_jsonl_value.max_bytes = body_max + 1;
              max_depth = 128;
              invalid_utf8 = Reject;
            }
            body.bytes
        with
        | Ok json -> Some json
        | Error _ -> None
      in
      k json

(* ------------------------------------------------------------ the request *)

let first_header (request : Http.Request.t) name =
  match Http.Header.get_multi (Http.Request.headers request) name with
  | v :: _ -> Some v
  | [] -> None

let unquote_plus text =
  let text = String.map (fun c -> if c = '+' then ' ' else c) text in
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
      if text.[i] = '%' && i + 2 < n + 0 && i + 2 <= n - 1 then (
        match (hex text.[i + 1], hex text.[i + 2]) with
        | Some h, Some l ->
            Buffer.add_char b (Char.chr ((h * 16) + l));
            go (i + 3)
        | _ ->
            Buffer.add_char b '%';
            go (i + 1))
      else (
        Buffer.add_char b text.[i];
        go (i + 1))
  in
  go 0;
  Buffer.contents b

(* the keys of request.query (yarl): '&'-separated, empty parts skipped, the
   key before the first '=', '+' a space, escapes decoded *)
let query_keys = function
  | None -> []
  | Some query ->
      String.split_on_char '&' query
      |> List.filter (( <> ) "")
      |> List.map (fun part ->
          let key =
            match String.index_opt part '=' with
            | Some i -> String.sub part 0 i
            | None -> part
          in
          unquote_plus key)

let view_request (request : Http.Request.t) target : View_render.request =
  let keys = query_keys (Request_target.query target) in
  {
    View_render.static = List.mem "static" keys;
    source = List.mem "source" keys;
    raw = List.mem "raw" keys;
    sec_fetch_dest = first_header request "sec-fetch-dest";
    is_get = Http.Request.meth request = `GET;
    has_range = Http.Header.mem (Http.Request.headers request) "range";
  }

(* ------------------------------------------------------------ /view *)

let read_at fd ~offset ~count =
  ignore (Unix.lseek fd offset Unix.SEEK_SET : int);
  let buf = Bytes.create (max count 0) in
  let rec go at =
    if at >= count then at
    else match Unix.read fd buf at (count - at) with 0 -> at | n -> go (at + n)
  in
  Bytes.sub_string buf 0 (go 0)

let view_headers = View_render.view_headers

let page request ~csp text =
  Static_files.answer request 200
    (view_headers
    @ [
        ("Content-Type", "text/html; charset=utf-8");
        ("Content-Security-Policy", csp);
      ])
    (Static_files.Text text)

(* a StreamResponse: chunked, each write one chunk *)
let framed_html files request fd (served : View_render.served_type) =
  let fields =
    view_headers
    @ [
        ("Content-Type", (served :> string));
        ("Content-Security-Policy", View_render.csp_active);
      ]
  in
  `Stream
    (fun _input output ->
      Fun.protect
        ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
        (fun () ->
          let keep_alive = Http.Request.is_keep_alive request in
          Eio.Buf_write.string output "HTTP/1.1 200 OK\r\n";
          List.iter
            (fun (n, v) -> Eio.Buf_write.string output (n ^ ": " ^ v ^ "\r\n"))
            (fields
            @ [
                ("Transfer-Encoding", "chunked");
                ("Connection", if keep_alive then "keep-alive" else "close");
              ]);
          Eio.Buf_write.string output "\r\n";
          let chunk s =
            if s <> "" then (
              Eio.Buf_write.string output
                (Printf.sprintf "%x\r\n" (String.length s));
              Eio.Buf_write.string output s;
              Eio.Buf_write.string output "\r\n";
              Eio.Buf_write.flush output)
          in
          let first = read_at fd ~offset:0 ~count:65536 in
          (match View_render.history_bridge_offset first with
          | None -> chunk first
          | Some offset ->
              chunk (String.sub first 0 offset);
              chunk files.history_bridge;
              chunk (String.sub first offset (String.length first - offset)));
          let rec rest () =
            let piece = Bytes.create 65536 in
            match Unix.read fd piece 0 65536 with
            | 0 -> ()
            | n ->
                chunk (Bytes.sub_string piece 0 n);
                rest ()
          in
          rest ();
          Eio.Buf_write.string output "0\r\n\r\n";
          Eio.Buf_write.flush output;
          if keep_alive then `Reusable else `Close))

let respond t request target (opened : View_policy.opened) ~close =
  let fd = opened.fd in
  let name = View_path.name opened.path in
  let size () = (Unix.fstat fd).Unix.st_size in
  let body =
    {
      View_render.size = size ();
      head = lazy (read_at fd ~offset:0 ~count:8192);
      prefix =
        lazy (read_at fd ~offset:0 ~count:(View_render.diff_max_bytes + 1));
    }
  in
  let r = view_request request target in
  let missing message =
    close ();
    prerr_endline ("mesh-web: view: " ^ message);
    internal request
  in
  let render_bounded limit render =
    match Fun.protect ~finally:close (fun () -> View_policy.read_bounded opened ~limit) with
    | Error `Too_large -> refusal request 404 None
    | Ok bytes -> render bytes
  in
  match View_render.plan r ~name body with
  | View_render.Too_large ->
      close ();
      refusal request 404 None
  | View_render.Stream { served; csp } ->
      let fields =
        view_headers
        @ [ ("Content-Type", (served :> string)) ]
        @
        match csp with
        | Some c -> [ ("Content-Security-Policy", c) ]
        | None -> []
      in
      Static_files.descriptor_response request ~fields fd
  | (View_render.Markdown_page | Diff_page _ | Code_page _ | Framed_html _)
    when Result.is_error t.files ->
      missing (match t.files with Error m -> m | Ok _ -> "")
  | View_render.Markdown_page ->
      let files = Result.get_ok t.files in
      render_bounded View_render.md_max_bytes (fun text ->
          let nonce = View_code.Nonce.generate () in
          page request
            ~csp:(View_render.markdown_csp nonce)
            (View_render.markdown_page ~template:files.markdown_template ~name ~text
               nonce))
  | View_render.Diff_page data ->
      let files = Result.get_ok t.files in
      close ();
      let nonce = View_code.Nonce.generate () in
      page request
        ~csp:(View_render.markdown_csp nonce)
        (View_render.diff_page ~template:files.diff_template ~name ~text:data
           nonce)
  | View_render.Code_page language ->
      let files = Result.get_ok t.files in
      render_bounded View_code.max_bytes (fun data ->
          let nonce = View_code.Nonce.generate () in
          page request
            ~csp:(View_code.code_csp nonce ~sandbox:View_render.sandbox_doc)
            (View_code.code_page ~template:files.code_template
               ~monaco_version:files.monaco_version ~name
               ~text:(View_code.decode_replace data)
               nonce ~language))
  | View_render.Framed_html served ->
      framed_html (Result.get_ok t.files) request fd served

let view_capability t cap =
    {
      View_policy.mode =
        (match View_capability.mode cap with
        | View_capability.File -> View_policy.File
        | View_capability.Directory -> View_policy.Directory);
      expiry = View_capability.expiry cap;
      covers = (fun ~scope -> View_capability.covers t.token cap ~scope);
    }

(* The extension accepts an existing file capability only. The caller cannot
   use a directory grant or ask the extension to sign a path. *)
let read_document t (doc : Lx_protocol.document_read) =
  match View_capability.parse ~now:(Unix.gettimeofday ()) doc.capability with
  | Error _ -> Error `Out_of_scope
  | Ok cap when View_capability.mode cap <> View_capability.File -> Error `Out_of_scope
  | Ok cap ->
      let capability = view_capability t cap in
      let rest = String.sub doc.target 1 (String.length doc.target - 1) in
      match with_policy t (fun p -> View_policy.admit p capability ~rest) with
      | Error _ -> Error `Out_of_scope
      | Ok admitted ->
          match View_accounts.refresh t.accounts with
          | Error _ -> Error `Unavailable
          | Ok () ->
              with_policy t (fun p ->
                  match View_policy.open_admitted p admitted with
                  | Error _ -> Error `Out_of_scope
                  | Ok opened ->
                      let fd = opened.fd in
                      Fun.protect ~finally:(fun () -> Unix.close fd) (fun () ->
                          let before = File_stat.fstat fd in
                          let total = before.size in
                          if total > View_render.md_max_bytes then Error `Too_large
                          else if doc.offset < 0 || (doc.offset >= total && doc.offset <> 0) then
                            Error `Out_of_scope
                          else
                            let count = min Lx_protocol.Bounds.chunk_bytes (total - doc.offset) in
                            let bytes = read_at fd ~offset:doc.offset ~count in
                            if String.length bytes <> count || File_stat.fstat fd <> before then
                              Error `Unavailable
                            else
                              let revision =
                                Printf.sprintf "%d:%d:%d:%d" opened.stats.st_dev opened.stats.st_ino
                                  total (File_stat.mtime_ns before)
                                |> Digestif.SHA256.digest_string |> Digestif.SHA256.to_hex
                              in
                              Ok { Lx_protocol.bytes; total; revision }))

let view_expired = "Link expired: reopen the document from the mesh"

let view t (proof : Auth.unauthenticated Auth.request)
    (ctx : Route_handler.context) =
  let _trace = (None [@mesh.profile.trace]) in
  (let request = ctx.request in
  let target = Request_view.target (Auth.view proof) in
  let path = Request_view.path (Auth.view proof) in
  let prefix = "/view/" in
  let tail =
    String.sub path (String.length prefix)
      (String.length path - String.length prefix)
  in
  let cap_text, rest =
    match String.index_opt tail '/' with
    | Some i ->
        ( String.sub tail 0 i,
          String.sub tail (i + 1) (String.length tail - i - 1) )
    | None -> (tail, "")
  in
  match View_capability.parse ~now:(Unix.gettimeofday ()) cap_text with
  | Error `Forbidden -> refusal request 403 None
  | Error `Expired -> refusal request 403 (Some view_expired)
  | Ok cap -> (
      let capability = view_capability t cap in
      match
        with_policy_traced _trace t (fun p ->
            (View_policy.guard (fun () -> View_policy.admit p capability ~rest) [@mesh.profile (_trace, "view.admit")]))
      with
      | Error e -> policy_refusal request e
      | Ok admitted -> (
          match View_accounts.refresh_traced _trace t.accounts with
          | Error `Protection_unavailable ->
              refusal request 503 (Some View_accounts.unavailable_text)
          | Ok () -> (
              let opened =
                with_policy_traced _trace t (fun p ->
                    (View_policy.open_admitted p admitted [@mesh.profile (_trace, "view.open")]))
              in
              match opened with
              | Error e -> policy_refusal request e
              | Ok opened -> (
                  (* A renderer can raise after the read has already closed the
                     descriptor. Never close a reused descriptor number. *)
                  let closed = ref false in
                  let close () =
                    if not !closed then (
                      closed := true;
                      try Unix.close opened.fd with Unix.Unix_error _ -> ())
                  in
                  match (respond t request target opened ~close [@mesh.profile (_trace, "view.respond")]) with
                  | response -> response
                  | exception exn ->
                      close ();
                      raise exn))))
  ) [@mesh.profile (_trace, "view.total")]

(* ------------------------------------------------------------ /viewlib *)

let viewlib t (proof : Auth.unauthenticated Auth.request)
    (ctx : Route_handler.context) =
  let path = Request_view.path (Auth.view proof) in
  let name =
    String.sub path 9 (String.length path - 9)
    (* "/viewlib/" *)
  in
  match View_render.viewlib name with
  | None -> refusal ctx.request 404 None
  | Some (View_render.Own file) ->
      t.serve_file ctx.request
        ~csp:[ ("Cache-Control", "no-cache") ]
        (Filename.concat t.static_dir file)
  | Some (View_render.Vendored file) ->
      t.serve_file ctx.request
        ~csp:[ ("Cache-Control", "max-age=86400") ]
        (String.concat "/" [ t.static_dir; "vendor"; file ])

let monaco_lib t (proof : Auth.unauthenticated Auth.request)
    (ctx : Route_handler.context) =
  let path = Request_view.path (Auth.view proof) in
  let prefix = "/viewlib/monaco/" in
  let tail =
    String.sub path (String.length prefix)
      (String.length path - String.length prefix)
  in
  match View_code.monaco_file ~monaco:t.monaco tail with
  | Error `Not_found -> refusal ctx.request 404 None
  | Error `Server_error -> internal ctx.request
  | Ok file ->
      t.serve_file ctx.request
        ~csp:
          [
            ("Cache-Control", "max-age=86400");
            ("X-Content-Type-Options", "nosniff");
            ("Access-Control-Allow-Origin", "*");
          ]
        (View_path.to_string file)

(* ------------------------------------------------------------ /api/view, /api/ls *)

let signer t : View_policy.signer =
 fun mode ~expiry ~scope ->
  View_capability.mac t.token
    (match mode with
    | View_policy.File -> View_capability.File
    | View_policy.Directory -> View_capability.Directory)
    ~expiry ~scope

let describe_document t target bases =
  match View_accounts.refresh t.accounts with
  | Error _ -> Error `Unavailable
  | Ok () ->
      with_policy t (fun p ->
          View_policy.reload_file_scope p;
          match View_policy.describe_file p (signer t) target ~bases with
          | Ok d when List.mem d.ext [ ".md"; ".markdown"; ".html"; ".htm"; ".diff"; ".patch" ] ->
              Ok (d.url, d.ext)
          | Ok _ | Error _ -> Error `Out_of_scope)

let api_view t (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  let _trace = (None [@mesh.profile.trace]) in
  (read_json ctx (function
    | Some (`Assoc _ as body) -> (
        match View_accounts.refresh_traced _trace t.accounts with
        | Error `Protection_unavailable ->
            Json_api.respond (Json_api.text 503 View_accounts.unavailable_text)
        | Ok () -> (
            match
              with_policy_traced _trace t (fun p ->
                  (View_policy.reload_file_scope p [@mesh.profile (_trace, "api_view.reload_scope")]);
                  View_policy.guard (fun () ->
                      (View_policy.describe_request p (signer t) body [@mesh.profile (_trace, "api_view.describe")])))
            with
            | Ok description ->
                json_reply (View_policy.description_json description)
            | Error e -> policy_refusal ctx.request e))
    | Some _ | None ->
        Json_api.respond (Json_api.text 400 "JSON object expected"))
  ) [@mesh.profile (_trace, "api_view.total")]

let api_ls t (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
  let _trace = (None [@mesh.profile.trace]) in
  (read_json ctx (fun json ->
      (* browse.api_ls does not refresh: it lists under the folders the last
         refresh protected, which server.py also refreshes in the background.
         The front refreshes them here so that its listings never hide less;
         a failure is not an answer of this route. *)
      (match View_accounts.refresh_traced _trace t.accounts with
      | Ok () | Error `Protection_unavailable -> ()
      | exception (Eio.Cancel.Cancelled _ as cancelled) -> raise cancelled
      | exception exn ->
          prerr_endline
            ("mesh-web: account protection: " ^ Printexc.to_string exn));
      let body = match json with Some j -> j | None -> `Null in
      match
        with_policy_traced _trace t (fun p ->
            View_policy.guard (fun () -> View_browse.request p body))
      with
      | Ok listing -> json_reply (View_browse.listing_json listing)
      | Error e -> policy_refusal ctx.request e)
  ) [@mesh.profile (_trace, "api_ls.total")]

(* ------------------------------------------------------------ /api/open, /api/stat *)

(* The hub's open queue, as [opens.OPENS]: an appended document and the
   targets a session opened *)
type opens = {
  record : (int -> Yojson.Safe.t) -> unit;
  targets : session:string -> string list;
}

(* [opens._json_object]: at most 256 KiB, "Invalid JSON body" when it is not
   JSON, "JSON object expected" when it is not an object *)
let opens_body_max = 256 * 1024

let read_opens_object (ctx : Route_handler.context) k =
  match Json_api.read_body ~cap:opens_body_max ctx.body with
  | Error `Unreadable -> Json_api.unreadable
  | Ok body when Json_api.over ~cap:opens_body_max body ->
      Json_api.respond
        (Json_api.error ~request:ctx.request
           (Json_api.Entity_too_large { max_size = opens_body_max }))
  | Ok body -> (
      match
        Mesh_jsonl_value.decode
          {
            Mesh_jsonl_value.max_bytes = opens_body_max + 1;
            max_depth = 128;
            invalid_utf8 = Reject;
          }
          body.bytes
      with
      | Ok (`Assoc fields) -> k fields
      | Ok _ ->
          Json_api.respond (Json_api.text 400 "JSON object expected")
      | Error _ -> Json_api.respond (Json_api.text 400 "Invalid JSON body"))

(* the session of a token; [None] for the owner ([request.get("mesh_session")]) *)
let caller_session = function
  | `Owner _ -> None
  | `Agent agent ->
      Some
        (Session_token.Session_name.to_string
           (Session_token.live_session (Auth.agent_session agent)))

let protected_then ?(trace = (None [@mesh.profile.trace])) t ctx k =
  match View_accounts.refresh_traced trace t.accounts with
  | Error `Protection_unavailable ->
      Json_api.respond (Json_api.text 503 View_accounts.unavailable_text)
  | Ok () -> k ()
  | exception (Eio.Cancel.Cancelled _ as cancelled) -> raise cancelled
  | exception _ -> internal ctx.Route_handler.request

let is_true fields key = List.assoc_opt key fields = Some (`Bool true)

(* [api_open]: the description, the session's file scope, the queue entry *)
let api_open t opens caller (ctx : Route_handler.context) =
  let _trace = (None [@mesh.profile.trace]) in
  (read_opens_object ctx (fun body ->
      protected_then ~trace:_trace t ctx (fun () ->
          let session = caller_session caller in
          let field key = List.assoc_opt key body in
          let outcome =
            with_policy_traced _trace t (fun p ->
                View_policy.reload_file_scope p;
                match
                  View_policy.guard (fun () ->
                      View_policy.describe_target p (signer t)
                        (Option.value ~default:`Null (field "target"))
                        ~base:(field "base") ~bases:None)
                with
                | Error e -> Error e
                | Ok d -> (
                    let scoped =
                      match session with
                      | Some _
                        when List.mem d.View_policy.ext
                               View_policy.session_file_scope_ext ->
                          View_policy.file_scope_only p d.target
                      | Some _ | None -> Ok ()
                    in
                    match scoped with
                    | Error e -> Error e
                    | Ok () ->
                        let watch = is_true body "watch" in
                        let mtime =
                          if watch then
                            Some
                              (match
                                 View_policy.stat_target p
                                   (View_path.to_string d.target)
                               with
                              | Ok (Some m) -> `String m
                              | Ok None | Error _ -> `Null)
                          else None
                        in
                        Ok (d, watch, mtime)))
          in
          match outcome with
          | Error e -> policy_refusal ctx.request e
          | Ok (d, watch, mtime) ->
              let target = View_path.to_string d.View_policy.target in
              let now = Wall_clock.now () in
              opens.record (fun seq ->
                  `Assoc
                    ([
                       ("kind", `String "file");
                       ("target", `String target);
                       ("ext", `String d.ext);
                       ( "sandbox",
                         match d.sandbox with
                         | Some s -> `String s
                         | None -> `Null );
                       ("inert", `Bool d.inert);
                       ("opens_links", `Bool d.opens_links);
                       ("opens_sessions", `Bool d.opens_sessions);
                       ("keeps_scroll", `Bool d.keeps_scroll);
                       ("seq", `Int seq);
                       ("at", `Float now);
                       ( "session",
                         match session with
                         | Some s -> `String s
                         | None -> `Null );
                       ("reload", `Bool (watch || is_true body "reload"));
                       ("watch", `Bool watch);
                     ]
                    @ (match caller with
                       | `Owner _ -> []
                       | `Agent a -> [ ("identity", `Float (Session_token.live_created (Auth.agent_session a))) ])
                    @ match mtime with Some m -> [ ("mtime", m) ] | None -> []));
              (* a session token must not be a read capability: no signed URL
                 goes back to it *)
              json_reply
                (match session with
                | Some _ ->
                    View_json.Object
                      [
                        ("kind", View_json.String "file");
                        ("target", View_json.String target);
                      ]
                | None -> View_policy.description_json d)))

(* [_stat_targets] *)
  ) [@mesh.profile (_trace, "api_open.total")]

let stat_targets body =
  match List.assoc_opt "targets" body with
  | Some (`List targets) when List.length targets <= 20 ->
      let texts =
        List.filter_map (function `String s -> Some s | _ -> None) targets
      in
      if List.length texts = List.length targets then Some texts else None
  | _ -> None

(* [api_stat]: the mtime of each target; a session only learns about the
   documents it opened itself *)
let api_stat t opens caller (ctx : Route_handler.context) =
  let _trace = (None [@mesh.profile.trace]) in
  (read_opens_object ctx (fun body ->
      match stat_targets body with
      | None ->
          Json_api.respond
            (Json_api.text 400 "targets: list of paths expected")
      | Some targets ->
          protected_then ~trace:_trace t ctx (fun () ->
              let opened =
                Option.map (fun session -> opens.targets ~session)
                  (caller_session caller)
              in
              let outcome =
                with_policy_traced _trace t (fun p ->
                    List.fold_left
                      (fun acc target ->
                        match acc with
                        | Error _ -> acc
                        | Ok found -> (
                            let visible =
                              match opened with
                              | None -> true
                              | Some opened -> List.mem target opened
                            in
                            match
                              if visible then
                                View_policy.stat_target p target
                              else Ok None
                            with
                            | Error e -> Error e
                            | Ok m ->
                                let value =
                                  match m with
                                  | Some m -> View_json.String m
                                  | None -> View_json.Null
                                in
                                (* a dict: a repeated target keeps its place
                                   and its last value *)
                                if List.mem_assoc target found then
                                  Ok
                                    (List.map
                                       (fun (k, v) ->
                                         if k = target then (k, value)
                                         else (k, v))
                                       found)
                                else Ok (found @ [ (target, value) ])))
                      (Ok []) targets)
              in
              match outcome with
              | Error e -> policy_refusal ctx.request e
              | Ok mtimes ->
                  json_reply
                    (View_json.Object
                       [ ("mtimes", View_json.Object mtimes) ])))
  ) [@mesh.profile (_trace, "api_stat.total")]

let opens_routes t opens =
  Route_handler.
    [
      Native (Route_registry.post_api_open, api_open t opens);
      Native (Route_registry.post_api_stat, api_stat t opens);
    ]

let routes t =
  Route_handler.
    [
      Native (Route_registry.post_api_view, api_view t);
      Native (Route_registry.post_api_ls, api_ls t);
      Native (Route_registry.get_view_rest, view t);
      Native (Route_registry.get_viewlib_monaco_rest, monaco_lib t);
      Native (Route_registry.get_viewlib_name, viewlib t);
    ]
