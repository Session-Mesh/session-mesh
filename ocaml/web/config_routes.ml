(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module J = Launch_json
module C = G5_config_route

(* what GET /api/config reads beside the owner *)
type report = {
  facts : Config_report.t;
  host : unit -> Yojson.Safe.t;  (** [await _config_host()] *)
  provisioning : unit -> G5_accounts_route.capabilities;
}

type t = {
  hub : Front_config.t;
  accounts : View_accounts.t;
  report : report option;
  owner_auth : Legacy_owner.t;
  secret : string;
  getenv : string -> string option;
  home : string;
  conf_dir : string;
  deny : unit -> string list;
  proxy_trust : Origin.proxy_trust;
  random_bytes : int -> string;
}

let create ~hub ~accounts ?report ~owner_auth ~secret ~getenv ~home ~conf_dir
    ~deny ~proxy_trust ~random_bytes () =
  {
    hub;
    accounts;
    report;
    owner_auth;
    secret;
    getenv;
    home;
    conf_dir;
    deny;
    proxy_trust;
    random_bytes;
  }

(* ------------------------------------------------------------ JSON *)

let rec to_launch_json : Yojson.Safe.t -> J.t option = function
  | `Null -> Some J.Null
  | `Bool b -> Some (J.Bool b)
  | `Int i -> Some (J.Int i)
  | `Float f when Float.is_finite f -> Some (J.Float f)
  | `Float _ | `Intlit _ -> None
  | `String s -> Some (J.String s)
  | `List l ->
      let items = List.map to_launch_json l in
      if List.mem None items then None
      else Some (J.List (List.filter_map Fun.id items))
  | `Assoc l ->
      let items = List.map (fun (k, v) -> (k, to_launch_json v)) l in
      if List.exists (fun (_, v) -> v = None) items then None
      else
        Some
          (J.Object
             (List.filter_map
                (fun (k, v) -> Option.map (fun v -> (k, v)) v)
                items))

let rec of_launch_json : J.t -> Yojson.Safe.t = function
  | J.Null -> `Null
  | J.Bool b -> `Bool b
  | J.Int i -> `Int i
  | J.Float f -> `Float f
  | J.String s -> `String s
  | J.List l -> `List (List.map of_launch_json l)
  | J.Object l -> `Assoc (List.map (fun (k, v) -> (k, of_launch_json v)) l)

(* ------------------------------------------------------------ the request *)

let first_header (request : Http.Request.t) name =
  match Http.Header.get_multi (Http.Request.headers request) name with
  | v :: _ -> Some v
  | [] -> None

let has_query view =
  match Request_target.query (Request_view.target view) with
  | None -> false
  | Some q -> List.exists (( <> ) "") (String.split_on_char '&' q)

(* request.cookies.get("mesh_elev"): read only when unambiguous (one Cookie
   header of visible ASCII, no quote or backslash, one mesh_elev pair);
   anything else names no elevation, stricter than aiohttp's parser *)
let elevation_cookie view =
  match Request_view.header view "cookie" with
  | Request_view.Absent | Request_view.Many -> None
  | Request_view.One header -> (
      if
        String.exists
          (fun c ->
            c = '"' || c = '\\'
            || (Char.code c < 0x20 && c <> '\t')
            || Char.code c > 0x7E)
          header
      then None
      else
        let trim = String.trim in
        let pairs =
          String.split_on_char ';' header
          |> List.filter_map (fun pair ->
              match String.index_opt pair '=' with
              | Some i when trim (String.sub pair 0 i) = C.elevation_cookie ->
                  Some
                    (trim
                       (String.sub pair (i + 1) (String.length pair - i - 1)))
              | Some _ | None -> None)
        in
        match pairs with [ v ] -> Some v | [] | _ :: _ :: _ -> None)

exception Unreadable

let body_request (ctx : Route_handler.context) view =
  let content_length =
    match first_header ctx.request "content-length" with
    | Some v -> int_of_string_opt (String.trim v)
    | None -> None
  in
  {
    C.has_query = has_query view;
    content_type = first_header ctx.request "content-type";
    content_length;
    read =
      (fun ~limit ->
        (* bounded_json_object reads limit + 1 bytes to see one too many *)
        match Json_api.read_body ~cap:(limit - 1) ctx.body with
        | Error `Unreadable -> raise Unreadable
        | Ok body -> body.Json_api.bytes);
  }

let binding t =
  match Legacy_owner.cookie_value t.owner_auth with
  | Ok value -> C.Binding.of_cookie_value value
  | Error message ->
      failwith ("the cookie generation cannot be read: " ^ message)

(* public_origin(request) when a forwarded header is repeated: Python reads
   the first of each *)
let first_origin t (ctx : Route_handler.context) view =
  let scheme = Request_view.scheme view and host = Request_view.host view in
  match Request_view.peer view with
  | Request_view.Remote | Request_view.Unix_socket -> (scheme, host)
  | Request_view.Loopback -> (
      let forwarded_host = first_header ctx.request "x-forwarded-host"
      and forwarded_proto = first_header ctx.request "x-forwarded-proto" in
      let forwarded_scheme =
        match forwarded_proto with
        | Some "http" -> Request_view.Http
        | Some "https" -> Request_view.Https
        | Some _ | None -> scheme
      in
      match t.proxy_trust with
      | Origin.Trust_forwarded_host ->
          ( forwarded_scheme,
            match forwarded_host with Some h when h <> "" -> h | _ -> host )
      | Origin.Keep_host_proxies_only -> (
          match forwarded_host with
          | Some h when String.equal h host -> (forwarded_scheme, host)
          | Some _ | None -> (scheme, host)))

let https t ctx view =
  match Origin.public_origin t.proxy_trust view with
  | Ok (Request_view.Https, _) -> true
  | Ok (Request_view.Http, _) -> false
  | Error `Ambiguous -> (
      match first_origin t ctx view with Request_view.Https, _ -> true | Request_view.Http, _ -> false)

(* ------------------------------------------------------------ the reply *)

let cookie_field = function
  | G5_http.Set
      { name; value; max_age; path; secure; http_only; same_site_strict } ->
      Printf.sprintf "%s=%s;%s Max-Age=%d; Path=%s;%s%s" name value
        (if http_only then " HttpOnly;" else "")
        max_age path
        (if same_site_strict then " SameSite=Strict" else "")
        (if secure then "; Secure" else "")
  | G5_http.Delete { name; path } ->
      Printf.sprintf
        "%s=\"\"; expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=%s"
        name path

let unhandled = "500 Internal Server Error\n\nServer got itself in trouble"

let respond (ctx : Route_handler.context) (reply : G5_http.reply) =
  match reply.body with
  | G5_http.Text text when reply.status = 500 && text = unhandled ->
      Json_api.respond
        (Json_api.error ~request:ctx.request Json_api.Internal_server_error)
  | G5_http.Json _ | G5_http.Raw_json _ | G5_http.Text _ ->
      let content_type, body =
        match reply.body with
        | G5_http.Json tree ->
            ("application/json; charset=utf-8", G5_json.dumps tree)
        | G5_http.Raw_json raw -> ("application/json", raw)
        | G5_http.Text text -> ("text/plain; charset=utf-8", text)
      in
      let fields =
        [ ("Content-Type", content_type) ]
        @ (if reply.no_store then [ ("Cache-Control", "no-store") ] else [])
        @ (match reply.retry_after with
          | Some s -> [ ("Retry-After", string_of_int s) ]
          | None -> [])
        @
        match reply.cookie with
        | Some c -> [ ("Set-Cookie", cookie_field c) ]
        | None -> []
      in
      Static_files.answer ctx.request reply.status fields
        (Static_files.Text body)

(* ------------------------------------------------------------ the launch state *)

let max_roots = 16
let max_path = 1024

let launch_view t : G5_config_view.launch =
  let launch = Front_config.call t.hub Front_config.Launch in
  let options = Front_config.call t.hub Front_config.Options in
  {
    G5_config_view.configured = Launch_settings.configured launch.settings;
    workspace_roots =
      List.map Launch_settings.root_path (Launch_settings.roots launch.settings);
    enabled_agents = Client_configuration.enabled_agents launch.settings;
    known_agents = Client_configuration.presets;
    revision = Option.map Launch_settings.revision_hex launch.revision;
    max_roots;
    max_path;
    defaults =
      (match Client_configuration.defaults ~home:t.home with
      | Ok d -> of_launch_json d
      | Error e -> failwith (Launch_settings.message e));
    agent_options = options.stored;
    options_revision =
      (match options.revision with
      | Some r -> Launch_settings.revision_hex r
      | None -> "");
    options_error = options.error;
  }

let launch_projection t () = G5_config_view.launch_projection (launch_view t)

(* declared_accounts(), awaited where a folder is judged: the aliases' login
   folders in the deny list before a root, a recent folder or a listed folder
   is accepted (server.py relies on its background refresh there). A failure
   is logged; the folders protected before stay protected. *)
let refreshed t =
  match View_accounts.refresh t.accounts with
  | Ok () | Error `Protection_unavailable -> ()
  | exception (Eio.Cancel.Cancelled _ as c) -> raise c
  | exception exn ->
      prerr_endline ("accounts refresh failed: " ^ Printexc.to_string exn)

(* _startable_dir: a folder a session may start in, resolved *)
let startable ~home ~places ~settings folder =
  match Launch_settings.realpath ~strict:true folder with
  | Error _ -> None
  | Ok resolved -> (
      match Unix.stat resolved with
      | exception Unix.Unix_error _ -> None
      | { Unix.st_kind = Unix.S_DIR; st_mtime; _ } ->
          let inside =
            resolved = home
            || String.starts_with ~prefix:(home ^ "/") resolved
            || home = "/"
          in
          if
            inside
            && Launch_settings.allows_cwd settings resolved = Ok true
            && not (Launch_settings.protected folder resolved places)
          then Some (resolved, st_mtime)
          else None
      | {
       Unix.st_kind =
         ( Unix.S_REG | Unix.S_CHR | Unix.S_BLK | Unix.S_LNK | Unix.S_FIFO
         | Unix.S_SOCK );
       _;
      } ->
          None)

(* _usable_recent_folders *)
let usable_recent_folders t (values : Yojson.Safe.t) =
  let folders = match values with `List l -> l | _ -> [] in
  let home =
    match Launch_settings.realpath ~strict:false t.home with
    | Ok h -> h
    | Error _ -> t.home
  in
  match Launch_settings.deny_places (t.deny ()) with
  | Error e -> failwith (Launch_settings.message e)
  | Ok places ->
      let settings = (Front_config.call t.hub Front_config.Launch).settings in
      List.filter_map
        (function
          | `String folder when Launch_settings.plain_folder folder ->
              Option.map fst (startable ~home ~places ~settings folder)
          | _ -> None)
        folders

(* runner_settings_projection *)
let runner_projection t (values : Yojson.Safe.t) : Yojson.Safe.t =
  G5_config_view.runner_settings_projection ~values
    ~usable_recent_folders:(usable_recent_folders t)
    ~max_length:G5_config_view.runner_max_length
    ~max_entries:G5_config_view.runner_max_entries

let failure (e : Launch_settings.error) : C.write_failure =
  match e with
  | Launch_settings.Conflict c ->
      C.Conflict
        {
          code = Launch_settings.conflict_code c;
          message = Launch_settings.message e;
        }
  | Launch_settings.Invalid _ | Launch_settings.Other_runner_version _ ->
      C.Invalid (Launch_settings.message e)
  | Launch_settings.Os_error m ->
      (* "[strerror] path: path": OSError.strerror *)
      let strerror =
        match (String.index_opt m '[', String.index_opt m ']') with
        | Some 0, Some j -> String.sub m 1 (j - 1)
        | _ -> m
      in
      C.Unwritable strerror
  | Launch_settings.Symlink_loop _ | Launch_settings.Symlinks_too_deep ->
      C.Unwritable (Launch_settings.message e)

let in_thread f = Eio_unix.run_in_systhread ~label:"launch settings" f

let write_launch t ~revision ~enabled_agents ~workspace_roots =
  match (to_launch_json enabled_agents, to_launch_json workspace_roots) with
  | Some agents, Some roots -> (
      let current = Front_config.call t.hub Front_config.Launch in
      (* read in this fiber: the policy is behind an Eio lock *)
      let deny = t.deny () in
      match
        in_thread (fun () ->
            Client_configuration.write_update ~env:t.getenv ~home:t.home ~deny
              ~agents ~roots ~expected:revision ~applied:current.revision)
      with
      | Ok (settings, revision) ->
          Front_config.call t.hub
            (Front_config.Set_launch
               { Front_config.settings; revision = Some revision });
          Ok ()
      | Error e -> Error (failure e))
  | None, _ | _, None -> Error (C.Invalid "a number Mesh cannot read")

let runner_settings_path t =
  Filename.concat t.conf_dir Launch_settings.runner_settings_file

let agent_options_path t =
  Filename.concat t.conf_dir Launch_settings.agent_options_file

let write_runner t changes =
  match to_launch_json changes with
  | None -> Error (C.Invalid "unknown runner setting")
  | Some changes -> (
      match
        in_thread (fun () ->
            Launch_settings.write_runner_settings (runner_settings_path t)
              changes)
      with
      | Ok values -> Ok (of_launch_json values)
      | Error e -> Error (failure e))

let write_options t ~revision ~changes =
  let expected = revision in
  match
    in_thread (fun () ->
        Client_configuration.write_agent_options (agent_options_path t)
          ~changes ~expected)
  with
  | Ok (stored, revision) ->
      Front_config.call t.hub
        (Front_config.Set_options
           { Front_config.stored; revision = Some revision; error = None });
      Ok ()
  | Error e -> Error (failure e)

(* ------------------------------------------------------------ options *)

let options_max_chars = 2048
let options_max_tokens = 32
let options_max_token = 512
let code_points s = Array.length (Py_unicode.code_points s)

(* parse_launch_options(kind, value, agents=KNOWN_AGENTS) *)
let parse_options ~kind (value : Yojson.Safe.t) =
  let bad text = Error (G5_http.exn 400 ~text) in
  match value with
  | `Null -> Ok []
  | `String s -> (
      if Mesh_python_text.unicode_strip s = "" then Ok []
      else if Client_registry.named_preset Mesh_clients.registry kind = None then
        bad "Options are for a known agent only"
      else if code_points s > options_max_chars then
        bad
          (Printf.sprintf "Options are longer than %d characters"
             options_max_chars)
      else if String.exists (fun c -> c = '\n' || c = '\r' || c = '\000') s then
        bad "Options must be on one line"
      else
        match Launch_shlex.split s with
        | Error Launch_shlex.No_closing_quotation ->
            bad "Options cannot be read: No closing quotation"
        | Error Launch_shlex.No_escaped_character ->
            bad "Options cannot be read: No escaped character"
        | Ok tokens ->
            if List.mem "" tokens then bad "Options hold an empty argument"
            else if List.length tokens > options_max_tokens then
              bad
                (Printf.sprintf "Options are more than %d tokens"
                   options_max_tokens)
            else if
              List.exists
                (fun tok -> code_points tok > options_max_token)
                tokens
            then
              bad
                (Printf.sprintf "One option is longer than %d bytes"
                   options_max_token)
            else Ok tokens)
  | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ ->
      bad "Options must be a string"

let rules =
  {
    C.known_agents = Client_configuration.presets;
    parse_options;
    refusal =
      (fun ~kind tokens ->
        match Client_registry.named_preset Mesh_clients.registry kind with
        | Some (module Client) -> Client.Launch.refusal ~preset:kind tokens
        | None -> None);
  }

(* ------------------------------------------------------------ the routes *)

let owner () =
  (* the guard proved the owner's browser: the cookie, no Authorization *)
  match C.Owner.admit ~has_authorization:false ~has_cookie:true with
  | Ok o -> o
  | Error _ -> assert false

let guarded f = try f () with Unreadable -> Json_api.unreadable

let elevate t (proof : Auth.browser_owner Auth.request)
    (ctx : Route_handler.context) =
  let view = Auth.view proof in
  guarded @@ fun () ->
  match
    C.bounded_json_object (body_request ctx view) ~limit:C.elevation_body_max
  with
  | Error reply -> respond ctx reply
  | Ok body ->
      (* secrets.token_urlsafe(32) *)
      let nonce = Mesh_secrets.token_urlsafe (t.random_bytes 32) in
      respond ctx
        (Front_config.call t.hub
           (Front_config.Elevate
              {
                owner = owner ();
                binding = binding t;
                secret = t.secret;
                nonce;
                https = https t ctx view;
                body;
              }))

let revoke t (proof : Auth.browser_owner Auth.request)
    (ctx : Route_handler.context) =
  let view = Auth.view proof in
  guarded @@ fun () ->
  match
    C.bounded_json_object (body_request ctx view) ~limit:C.elevation_body_max
  with
  | Error reply -> respond ctx reply
  | Ok body ->
      respond ctx
        (Front_config.call t.hub
           (Front_config.Revoke
              { owner = owner (); cookie = elevation_cookie view; body }))

let deps t view ctx =
  {
    C.lock = (fun f -> Front_config.with_write_lock t.hub f);
    elevation =
      (fun () ->
        Front_config.call t.hub
          (Front_config.Require
             { binding = binding t; cookie = elevation_cookie view }));
    body = (fun ~limit -> C.bounded_json_object (body_request ctx view) ~limit);
    write_launch = write_launch t;
    write_runner = write_runner t;
    runner_projection = runner_projection t;
    launch_projection = launch_projection t;
    launch_revision =
      (fun () ->
        Option.map Launch_settings.revision_hex
          (Front_config.call t.hub Front_config.Launch).revision);
    options_revision =
      (fun () ->
        match (Front_config.call t.hub Front_config.Options).revision with
        | Some r -> Launch_settings.revision_hex r
        | None -> "");
    write_options = write_options t;
  }

let launch t (proof : Auth.browser_owner Auth.request)
    (ctx : Route_handler.context) =
  let view = Auth.view proof in
  refreshed t;
  guarded @@ fun () -> respond ctx (C.launch (deps t view ctx) (owner ()))

let launch_options t (proof : Auth.browser_owner Auth.request)
    (ctx : Route_handler.context) =
  let view = Auth.view proof in
  guarded @@ fun () ->
  respond ctx (C.launch_options (deps t view ctx) rules (owner ()))

(* ------------------------------------------------------------ /api/dirs *)

let dedupe l =
  List.rev
    (List.fold_left
       (fun acc x -> if List.mem x acc then acc else x :: acc)
       [] l)

let rec take n = function
  | x :: rest when n > 0 -> x :: take (n - 1) rest
  | _ -> []

(* _visible_dir_entry: not hidden, a directory (a link followed); one that
   cannot be examined is left out alone *)
let visible_dir parent name =
  (not (String.starts_with ~prefix:"." name))
  &&
  match Unix.stat (Filename.concat parent name) with
  | { Unix.st_kind = Unix.S_DIR; _ } -> true
  | {
   Unix.st_kind =
     ( Unix.S_REG | Unix.S_CHR | Unix.S_BLK | Unix.S_LNK | Unix.S_FIFO
     | Unix.S_SOCK );
   _;
  } ->
      false
  | exception Unix.Unix_error _ -> false

(* the first [n] entries of a directory, in the system's order (os.scandir) *)
let first_entries dir n =
  let handle = Unix.opendir dir in
  Fun.protect
    ~finally:(fun () -> Unix.closedir handle)
    (fun () ->
      let rec go acc k =
        if k >= n then List.rev acc
        else
          match Unix.readdir handle with
          | "." | ".." -> go acc k
          | name -> go (name :: acc) (k + 1)
          | exception End_of_file -> List.rev acc
      in
      go [] 0)

(* _listed_children: newest first, a stable sort as Python's *)
let listed_children ~home ~places ~settings ~scanned ~per_parent parent =
  let found =
    List.filter_map
      (fun name ->
        if visible_dir parent name then Some (Filename.concat parent name)
        else None)
      (first_entries parent scanned)
  in
  let dirs =
    List.filter_map
      (fun path ->
        Option.map
          (fun (_, mtime) -> (path, mtime))
          (startable ~home ~places ~settings path))
      found
  in
  List.stable_sort (fun (_, a) (_, b) -> compare b a) dirs
  |> take per_parent |> List.map fst

(* project_dirs *)
let project_dirs ~home_typed ~deny ~settings ?(per_parent = 80)
    ?(scanned = 2000) ?(total = 200) () =
  let home =
    match Launch_settings.realpath ~strict:false home_typed with
    | Ok h -> h
    | Error _ -> home_typed
  in
  match Launch_settings.deny_places deny with
  | Error e -> failwith (Launch_settings.message e)
  | Ok places ->
      let roots =
        List.map Launch_settings.root_path (Launch_settings.roots settings)
      in
      let home_path = Launch_settings.pathlib home_typed in
      let parents =
        if Launch_settings.configured settings then roots
        else [ Launch_settings.pathlib (home_typed ^ "/dev") ]
      in
      let first =
        List.filter
          (fun p -> Option.is_some (startable ~home ~places ~settings p))
          (dedupe (home_path :: roots))
      in
      let out =
        List.fold_left
          (fun out parent ->
            if List.length out >= total then out
            else
              match
                listed_children ~home ~places ~settings ~scanned ~per_parent
                  parent
              with
              | children -> dedupe (out @ children)
              | exception Unix.Unix_error _ -> out)
          (dedupe first) parents
      in
      take total out

let dirs t (_ : Auth.owner Auth.request) (_ : Route_handler.context) =
  refreshed t;
  let deny = t.deny () in
  let settings = (Front_config.call t.hub Front_config.Launch).settings in
  let listed =
    in_thread (fun () -> project_dirs ~home_typed:t.home ~deny ~settings ())
  in
  Json_api.respond
    (Json_api.json_response 200
       (Mesh_project_reads.Pyjson.dumps_default
          (`List (List.map (fun d -> `String d) listed))))

let get_pins t (_ : Auth.browser_owner Auth.request) ctx =
  respond ctx (in_thread (fun () -> Shared_pins.handle ~registry:Mesh_clients.registry ~dir:t.conf_dir None))

let post_pins t proof ctx =
  match C.bounded_json_object (body_request ctx (Auth.view proof)) ~limit:8192 with
  | Error reply -> respond ctx reply
  | Ok fields -> respond ctx (Front_config.with_write_lock t.hub (fun () ->
      in_thread (fun () -> Shared_pins.handle ~registry:Mesh_clients.registry ~dir:t.conf_dir (Some fields))))

let get_workspaces t (_ : Auth.browser_owner Auth.request) ctx =
  respond ctx (in_thread (fun () -> Shared_workspaces.handle ~dir:t.conf_dir None))

let post_workspaces t (proof : Auth.browser_owner Auth.request) (ctx : Route_handler.context) =
  let cap = Shared_workspaces.limit in
  if has_query (Auth.view proof) then respond ctx (G5_http.exn 400)
  else if G5_http.content_type (first_header ctx.request "content-type") <> "application/json"
  then respond ctx (G5_http.exn 415)
  else match Json_api.read_body ~cap ctx.body with
    | Error `Unreadable -> Json_api.unreadable
    | Ok body when Json_api.over ~cap body -> respond ctx (G5_http.exn 413)
    | Ok body ->
        match in_thread (fun () -> Shared_workspaces.decode body.bytes) with
        | None -> respond ctx (G5_http.exn 400)
        | Some _ as command ->
            respond ctx (Front_config.with_write_lock t.hub (fun () ->
              in_thread (fun () -> Shared_workspaces.handle ~dir:t.conf_dir command)))

(* api_dirs_recent *)
let dirs_recent t (proof : Auth.browser_owner Auth.request)
    (ctx : Route_handler.context) =
  let view = Auth.view proof in
  guarded @@ fun () ->
  match
    C.bounded_json_object (body_request ctx view) ~limit:C.config_body_max
  with
  | Error reply -> respond ctx reply
  | Ok body -> (
      match body with
      | [ ("folders", `List folders) ] when List.length folders <= 8 ->
          refreshed t;
          respond ctx
            (Front_config.with_write_lock t.hub (fun () ->
                 let usable = usable_recent_folders t (`List folders) in
                 match
                   in_thread (fun () ->
                       Launch_settings.add_recent_folders
                         (runner_settings_path t) usable ~newest:false)
                 with
                 | Ok kept ->
                     G5_http.json
                       (`Assoc
                          [
                            ( "recent_folders",
                              `List (List.map (fun f -> `String f) kept) );
                          ])
                 | Error e ->
                     prerr_endline
                       ("dirs/recent: recent folders not moved: "
                      ^ Launch_settings.message e);
                     G5_http.json ~status:503
                       (`Assoc [ ("error", `String "settings-unreadable") ])))
      | _ -> respond ctx (G5_http.exn 400 ~text:"Invalid fields"))

(* ------------------------------------------------------------ GET /api/config *)

(* api_config *)
let config t report (proof : Auth.browser_owner Auth.request)
    (ctx : Route_handler.context) =
  let view = Auth.view proof in
  if has_query view then respond ctx (G5_http.exn 400)
  else
    let origin =
      match Origin.public_origin t.proxy_trust view with
      | Ok origin -> origin
      | Error `Ambiguous -> first_origin t ctx view
    in
    let host = report.host () in
    (* the aliases before the report (server.py reads them after it, and
       relies on its background refresh for the recent folders shown) *)
    refreshed t;
    let launch = Front_config.call t.hub Front_config.Launch in
    let base =
      Config_report.report report.facts ~origin ~host
        ~launch_settings:launch.settings ~launch:(launch_projection t ())
        ~runner_settings:
          (runner_projection t
             (of_launch_json
                (Launch_settings.read_runner_settings (runner_settings_path t))))
    in
    let accounts = View_accounts.accounts t.accounts in
    let file =
      match accounts.file with
      | Front_config.Absent -> `Absent
      | Front_config.Refused -> `Refused
      | Front_config.Read_whole -> `Ok
    in
    let projection =
      G5_aliases.projection
        {
          G5_aliases.accounts = accounts.declared;
          launch_profiles = accounts.launch_profiles;
        }
    in
    let accounts_available =
      G5_config_view.accounts_available ~file
        ~native:(View_accounts.native_profile_mode t.accounts)
    in
    let provisioning = report.provisioning () in
    let elevation_left =
      Front_config.call t.hub
        (Front_config.Seconds_left
           { binding = binding t; cookie = elevation_cookie view })
    in
    respond ctx
      (G5_http.json
         (G5_config_view.finish ~report:base ~accounts:projection
            ~accounts_available ~provisioning ~elevation_left))

let clear_elevations t = Front_config.call t.hub Front_config.Clear_elevations

let routes t =
  (match t.report with
    | Some report ->
        [
          Route_handler.Native (Route_registry.get_api_config, config t report);
        ]
    | None -> [])
  @ Route_handler.
      [
        Native (Route_registry.post_api_config_elevate, elevate t);
        Native (Route_registry.post_api_config_elevate_revoke, revoke t);
        Native (Route_registry.post_api_config_launch, launch t);
        Native (Route_registry.post_api_config_launch_options, launch_options t);
        Native (Route_registry.get_api_dirs, dirs t);
        Native (Route_registry.get_api_pins, get_pins t);
        Native (Route_registry.post_api_pins, post_pins t);
        Native (Route_registry.get_api_workspaces, get_workspaces t);
        Native (Route_registry.post_api_workspaces, post_workspaces t);
        Native (Route_registry.post_api_dirs_recent, dirs_recent t);
      ]

(* ------------------------------------------------------------ wiring *)

let monotonic () =
  Int64.to_float (Mtime.to_uint64_ns (Mtime_clock.now ())) /. 1e9

let random_bytes n =
  In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n)

let home_of getenv =
  match getenv "HOME" with
  | Some h when h <> "" -> h
  | Some _ | None -> (Unix.getpwuid (Unix.getuid ())).pw_dir

let hub_of_environment ~conf_dir ~getenv =
  let ( let* ) = Result.bind in
  let home = home_of getenv in
  let* settings, revision =
    Result.map_error Launch_settings.message
      (Client_configuration.load_with_revision ~env:getenv ~home)
  in
  let options =
    match
      Client_configuration.load_agent_options
        (Filename.concat conf_dir Launch_settings.agent_options_file)
    with
    | Ok (stored, revision) -> { Front_config.stored; revision; error = None }
    | Error e ->
        let message = Launch_settings.message e in
        prerr_endline ("launch options: " ^ message);
        { Front_config.stored = []; revision = None; error = Some message }
  in
  Ok
    (Front_config.create
       { Front_config.mono = monotonic; log = prerr_endline }
       ~launch:{ Front_config.settings; revision }
       ~options)

let of_environment ~hub ~accounts ?report ~conf_dir ~getenv ~proxy_trust ~deny
    () =
  let ( let* ) = Result.bind in
  let token_file = Filename.concat conf_dir "token" in
  let* text =
    try Ok (In_channel.with_open_bin token_file In_channel.input_all)
    with Sys_error e -> Error e
  in
  let* token =
    Result.map_error
      (fun _ -> token_file ^ ": not a usable token")
      (Master_token.of_file_text text)
  in
  let generation =
    Legacy_owner.Generation_cache.create ~warn:prerr_endline
      (Filename.concat conf_dir "cookie-generation")
  in
  Ok
    (create ~hub ~accounts ?report
       ~owner_auth:(Legacy_owner.create token generation)
       ~secret:(Mesh_python_text.unicode_strip text)
       ~getenv ~home:(home_of getenv) ~conf_dir ~deny ~proxy_trust ~random_bytes
       ())

(* _record_recent_folder after the owner's browser started a session: the folder, resolved, first in
   the runner's recent folders, under LAUNCH_WRITE_LOCK; a failure is logged, never raised *)
let record_recent_folder t cwd =
  match
    Front_config.with_write_lock t.hub (fun () ->
        let resolved =
          match Launch_settings.realpath ~strict:false cwd with Ok r -> r | Error _ -> cwd
        in
        match usable_recent_folders t (`List [ `String resolved ]) with
        | [] -> ()
        | usable -> (
            match
              in_thread (fun () ->
                  Launch_settings.add_recent_folders (runner_settings_path t) usable ~newest:true)
            with
            | Ok _ -> ()
            | Error e -> print_endline ("new: recent folder not recorded: " ^ Launch_settings.message e)))
  with
  | exception (Eio.Cancel.Cancelled _ as c) -> raise c
  | exception exn -> print_endline ("new: recent folder not recorded: " ^ Printexc.to_string exn)
  | () -> ()
