(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The native routes of the front: which registry routes it answers itself
   (written out here, not taken from the code that declares them), that every
   other route is still forwarded, and the pieces the handlers share: the
   PTY host request and aiohttp's error bodies. *)

let unused _ = Alcotest.fail "a backend was called"

let g1 =
  G1_routes.routes
    {
      G1_routes.work = (fun _ ~body:_ -> unused ());
      project_host = unused;
      artifacts = (fun ~body:_ ~disconnected:_ -> unused ());
      issues = (fun ~body:_ ~disconnected:_ -> unused ());
    }

let assets =
  match Demo_render.Assets.make ~js:"" ~css:"" with
  | Ok a -> a
  | Error `Embeds_a_closing_tag -> assert false

let g2 =
  G2_routes.routes
    {
      G2_routes.host = unused;
      board = unused;
      demo =
        Demo_file_backend.of_scenes_path
          (Option.get (Board_ids.Store_path.of_string "/nonexistent/d.json"));
      assets = Some assets;
      new_id = unused;
      blocking = (fun f -> f ());
    }

let g6 =
  G6_routes.routes { G6_routes.home = unused; blocking = (fun f -> f ()) }

(* A static directory for the G8 routes: [files] written under a new temporary
   directory. *)
let static_dir files =
  let dir = Filename.temp_dir "g8-static-" "" in
  List.iter
    (fun (name, text) ->
      let path = Filename.concat dir name in
      let parent = Filename.dirname path in
      if not (Sys.file_exists parent) then Sys.mkdir parent 0o700;
      Out_channel.with_open_bin path (fun oc -> output_string oc text))
    files;
  dir

let root_of dir =
  match Static_policy.root dir with Ok r -> r | Error e -> Alcotest.fail e

(* The G3 and G5 handlers, built on values none of these tests calls. *)
let with_natives f =
  Eio_main.run @@ fun env ->
  let conf = Filename.temp_dir "native-routes-" "" in
  let policy =
    View_policy.configure ~home:conf ~conf_dir:conf
      ~env:(fun _ -> None)
      ~store_owner:false ()
  in
  let token =
    match Master_token.of_file_text (String.make 40 'x') with
    | Ok t -> t
    | Error _ -> Alcotest.fail "token"
  in
  let hub =
    Front_config.create
      { Front_config.mono = (fun () -> 0.); log = ignore }
      ~launch:
        {
          Front_config.settings = Launch_settings.unconfigured;
          revision = None;
        }
      ~options:{ Front_config.stored = []; revision = None; error = None }
  in
  let accounts =
    View_accounts.create ~hub ~history:View_accounts.Read_only ~conf_dir:conf
      ~list_accounts:(fun () -> unused ())
      ~apply:ignore ~sleep:ignore ~log:ignore
  in
  let files = Error "not read in this test" in
  let g3 =
    G3_routes.create ~policy ~token ~accounts ~static_dir:conf ~files
      ~fs:(Eio.Stdenv.fs env)
  in
  let g5 =
    G5_accounts_front.create ~hub
      ~mgr:(Eio.Stdenv.process_mgr env)
      ~clock:(Eio.Stdenv.clock env)
      ~helper:(fun () -> None)
      ~conf_dir:conf
      ~list_sessions:(fun () -> None)
      ~proxy_trust:Origin.Keep_host_proxies_only
  in
  let files =
    Eio.Switch.run @@ fun sw ->
    Files_routes.routes
      (Files_routes.create ~sw
         ~mgr:(Eio.Stdenv.process_mgr env)
         ~getenv:(fun _ -> None)
         ~cache_dir:conf
         ~now:(fun () -> 0.)
         ~log:ignore)
  in
  Fun.protect
    ~finally:(fun () -> try Unix.rmdir conf with Unix.Unix_error _ -> ())
    (fun () ->
      f
        (g1 @ g2 @ g6 @ G3_routes.routes g3 @ files
        @ G5_accounts_front.routes g5
        @ G8_routes.routes ~fs:(Eio.Stdenv.fs env) (root_of (static_dir []))))

(* The cutover list of group G1. GET /api/portfolio/diff/{selector} is not in
   it: its selectors are signed with server.py's per-process key. *)
let cutover_g1 =
  [
    "POST /api/projects/v1";
    "POST /api/work/v1";
    "POST /api/projects/artifacts/v1";
    "POST /api/projects/issues/v1";
  ]

(* Groups G3 and G5: the viewer routes and the account profile and consent routes. *)
let cutover_g3_g5 =
  [
    "POST /api/view";
    "POST /api/ls";
    "GET /view/{tail:.*}";
    "GET /viewlib/monaco/{tail:.+}";
    "GET /viewlib/{name}";
    "POST /api/upload";
    "POST /api/external-open";
    "GET /api/accounts/profiles";
    "POST /api/accounts/profiles/create";
    "POST /api/accounts/profiles/provision";
    "GET /api/accounts/profiles/provision-inspect";
    "POST /api/accounts/profiles/provision-acknowledge";
    "GET /api/accounts/profiles/provision-receipts";
    "POST /api/accounts/profiles/provision-forget-receipt";
    "GET /api/accounts/consent";
    "POST /api/accounts/consent/set-global";
    "POST /api/accounts/consent/set-pair";
    "POST /api/accounts/consent/remove-pair";
    "POST /api/accounts/consent/reset";
  ]

let forwarded_g3_g5 =
  [
    "POST /api/open";
    "POST /api/stat";
    "GET /api/dirs";
    "GET /api/pins";
    "POST /api/pins";
    "GET /api/workspaces";
    "POST /api/workspaces";
    "POST /api/dirs/recent";
    "GET /api/config";
    "POST /api/config/elevate";
    "POST /api/config/elevate/revoke";
    "POST /api/config/launch";
    "POST /api/config/launch-options";
  ]

(* Group G2: the whiteboard reads and the demo scene store routes. *)
let cutover_g2 =
  [
    "GET /api/board/@self";
    "GET /api/board/@self/revisions";
    "GET /api/board/@self/revision";
    "GET /api/board/@self/revision/diff";
    "GET /api/board/@self/latest-change";
    "GET /api/demo-scene/@self";
    "GET /api/demo-scene/@self/revisions";
    "PUT /api/demo-scene/@self";
    "GET /api/demo-scene/@self/catalog";
    "POST /api/demo-scene/@self/catalog";
    "GET /api/demo-scene/@self/selected";
    "PUT /api/demo-scene/@self/selected";
    "GET /api/demo-scene/@self/selected/revisions";
    "POST /api/demo-scene/@self/selected/restore";
    "GET /api/demo-scene/{name}/catalog";
    "GET /api/demo-scene/{name}/selected";
    "GET /api/demo-scene/{name}/selected/revisions";
    "POST /api/demo-scene/{name}/selected/restore";
    "GET /api/demo-scene/{name}";
    "GET /demo-scene/{name}/{demo_id}/{version}";
    "GET /demo-scene/{name}/{version}";
    "GET /api/board/{name}/revisions";
    "GET /api/board/{name}/revision";
    "GET /api/board/{name}/revision/diff";
    "GET /api/board/{name}";
  ]

(* Group G6: the documents list. *)
let cutover_g6 = [ "GET /api/docs" ]
(* Group G8: the interface page and the app files. *)
let cutover_g8 =
  [
    "GET /";
    "GET /sw.js";
    "GET /manifest.webmanifest";
    "GET /favicon.svg";
  ]

(* The six /api/transcribe routes stay forwarded: the dictation worker is a
   child of server.py. *)
let dictation =
  [
    "GET /api/transcribe/config";
    "POST /api/transcribe";
    "GET /api/transcribe/request/{request_id}";
    "GET /api/transcribe/{job_id}";
    "POST /api/transcribe/{job_id}/cancel";
    "POST /api/transcribe/{job_id}/settle";
  ]

let cutover = cutover_g1 @ cutover_g2 @ cutover_g6 @ cutover_g3_g5 @ cutover_g8

(* Kept forwarded on purpose: the board writes and the open requests publish to
   server.py's signal registry and open queue; the History routes use its
   index, locks and session listing. *)
let kept_forwarded =
  [
    "GET /api/portfolio/diff/{selector}";
    "PUT /api/board/@self";
    "PUT /api/board/{name}";
    "POST /api/board/@self/revision/restore";
    "POST /api/board/{name}/revision/restore";
    "POST /api/board/@self/open";
    "POST /api/board/@self/refresh";
    "POST /api/demo-scene/@self/open";
    "POST /api/demo-scene/@self/open-named";
    "GET /api/history";
    "GET /api/history/search";
    "POST /api/history/resume";
    "GET /api/history/{agent}/{sid}";
    "DELETE /api/history/{agent}/{sid}";
  ] @ forwarded_g3_g5 @ dictation

let own =
  [
    ("GET /ws/control/events", Front_auth.Control_socket);
    ("GET /ws/{name}", Front_auth.Terminal_socket);
    ("POST /api/logout-all", Front_auth.Forwarded_then_revoke_sockets);
  ]

let dispositions native =
  match Front_auth.dispositions ~native with
  | Ok d -> d
  | Error e -> Alcotest.fail e

let registry_ids =
  List.map (fun (Route.Route r) -> Route.id r) Route_registry.all

let sort = List.sort compare

let every_route_once () =
  Alcotest.(check bool) "control socket is registered" true
    (List.mem "GET /ws/control/events" registry_ids);
  with_natives @@ fun natives ->
  let d = dispositions natives in
  Alcotest.(check (list string))
    "each registry route exactly once" (sort registry_ids)
    (sort (List.map fst d))

let native_set () =
  with_natives @@ fun natives ->
  let d = dispositions natives in
  let native =
    List.filter_map
      (fun (id, k) -> if k = Front_auth.Native_route then Some id else None)
      d
  in
  Alcotest.(check (list string))
    "native routes = the cutover list" (sort cutover) (sort native);
  Alcotest.(check (list string))
    "declared in this order" cutover
    (List.map Route_handler.id natives)

let rest_forwarded () =
  with_natives @@ fun natives ->
  let d = dispositions natives in
  List.iter
    (fun (id, k) ->
      match List.assoc_opt id own with
      | Some expected -> Alcotest.(check bool) id true (k = expected)
      | None ->
          if List.mem id cutover then ()
          else
            Alcotest.(check bool)
              (id ^ " is forwarded or a static file")
              true
              (k = Front_auth.Forwarded || k = Front_auth.Static_file))
    d;
  List.iter
    (fun id ->
      Alcotest.(check bool)
        (id ^ " stays forwarded") true
        (List.assoc id d = Front_auth.Forwarded))
    kept_forwarded

let none_native () =
  let d = dispositions [] in
  Alcotest.(check bool)
    "without native routes nothing is native" true
    (List.for_all (fun (_, k) -> k <> Front_auth.Native_route) d)

let refused_twice () =
  (with_natives @@ fun natives ->
   match Front_auth.dispositions ~native:(natives @ [ List.hd g2 ]) with
   | Ok _ -> Alcotest.fail "a route declared native twice built a table"
   | Error _ -> ());
  ( with_natives @@ fun natives ->
    match
      Front_auth.dispositions ~native:(natives @ [ List.nth natives (List.length (g1 @ g2 @ g6)) ])
    with
    | Ok _ -> Alcotest.fail "the view route declared native twice built a table"
    | Error _ -> () );
  let ws =
    Route_handler.Native
      (Route_registry.get_ws_name, fun _ _ -> Ws_http.respond ~status:`OK "")
  in
  match Front_auth.dispositions ~native:[ ws ] with
  | Ok _ ->
      Alcotest.fail "a route of the front's own declared native built a table"
  | Error _ -> ()

(* server.host's judgement of a reply *)
let judge () =
  let check name expected reply =
    let got =
      match Host_request.judge (Yojson.Safe.from_string reply) with
      | Host_request.Reply _ -> "reply"
      | Host_request.Refused t -> "refused:" ^ t
      | Host_request.Refused_not_text -> "type-error"
      | Host_request.Unreachable -> "unreachable"
    in
    Alcotest.(check string) name expected got
  in
  check "no error" "reply" {|{"ok": true}|};
  check "empty error is false" "reply" {|{"error": ""}|};
  check "error null" "reply" {|{"error": null}|};
  check "error zero" "reply" {|{"error": 0}|};
  check "error text" "refused:bad op" {|{"error": "bad op"}|};
  check "last duplicate wins" "refused:b" {|{"error": "a", "error": "b"}|};
  check "last duplicate false" "reply" {|{"error": "a", "error": ""}|};
  check "error number" "type-error" {|{"error": 5}|};
  check "error list" "type-error" {|{"error": ["x"]}|};
  check "error true" "type-error" {|{"error": true}|};
  check "a list" "reply" {|[{"error": "x"}]|}

(* A PTY host double: what [recv] answers, and what was sent. *)
let fake ?(connect = true) answer sent : (module Term_session.PTY) =
  (module struct
    type conn = unit

    let connect ~sw:_ = if connect then Ok () else Error `Host_unreachable

    let send () (f : Mesh_wire.frame) =
      sent := Some f;
      Ok ()

    let recv () = answer ()
    let close () = ()
  end)

let request () =
  Eio_main.run @@ fun env ->
  let clock = Eio.Stdenv.clock env in
  let run ?connect answer =
    let sent = ref None in
    let outcome =
      Host_request.request
        (fake ?connect answer sent)
        ~clock
        (`Assoc [ ("op", `String "\xc3\xa9") ])
    in
    (outcome, !sent)
  in
  let is_unreachable name (o, _) =
    Alcotest.(check bool)
      name true
      (match o with Host_request.Unreachable -> true | _ -> false)
  in
  (match
     run (fun () -> Ok { Mesh_wire.kind = 'C'; payload = {|{"x": 1}|} })
   with
  | Host_request.Reply (`Assoc [ ("x", `Int 1) ]), Some f ->
      Alcotest.(check char) "a C frame" 'C' f.kind;
      Alcotest.(check string)
        "json.dumps of the request" {|{"op": "\u00e9"}|} f.payload
  | _ -> Alcotest.fail "the reply");
  is_unreachable "no host" (run ~connect:false (fun () -> Alcotest.fail "recv"));
  is_unreachable "closed" (run (fun () -> Error `Closed));
  is_unreachable "another kind"
    (run (fun () -> Ok { Mesh_wire.kind = 'D'; payload = "{}" }));
  is_unreachable "not JSON"
    (run (fun () -> Ok { Mesh_wire.kind = 'C'; payload = "{" }));
  is_unreachable "not UTF-8"
    (run (fun () -> Ok { Mesh_wire.kind = 'C'; payload = "\"\xff\"" }))

let request_timeout () =
  Eio_main.run @@ fun env ->
  let clock = Eio.Stdenv.clock env in
  let mock = Eio_mock.Clock.make () in
  ignore clock;
  let sent = ref None in
  let pty = fake (fun () -> Eio.Fiber.await_cancel ()) sent in
  Eio.Fiber.both
    (fun () ->
      match Host_request.request pty ~clock:mock (`Assoc []) with
      | Host_request.Unreachable -> ()
      | _ -> Alcotest.fail "a host that does not answer")
    (fun () ->
      Eio.Fiber.yield ();
      Eio_mock.Clock.advance mock)

let errors () =
  let req headers =
    Http.Request.make ~meth:`POST
      ~headers:(Http.Header.of_list headers)
      "/api/work/v1"
  in
  let check name (status, ct, body) (r : Json_api.reply) =
    Alcotest.(check (triple int string string))
      name (status, ct, body)
      (r.status, r.content_type, r.body)
  in
  let plain = "text/plain; charset=utf-8" in
  check "401"
    (401, plain, "401: Unauthorized")
    (Json_api.error ~request:(req []) Json_api.Unauthorized);
  check "413"
    (413, plain, "Maximum request body size 131072 exceeded.")
    (Json_api.error ~request:(req [])
       (Json_api.Entity_too_large { max_size = 131072 }));
  check "400"
    (400, plain, "Invalid project request")
    (Json_api.error ~request:(req [])
       (Json_api.Bad_request "Invalid project request"));
  check "500"
    (500, plain, "500 Internal Server Error\n\nServer got itself in trouble")
    (Json_api.error ~request:(req []) Json_api.Internal_server_error);
  check "500 for a browser"
    ( 500,
      "text/html; charset=utf-8",
      "<html><head><title>500 Internal Server Error</title></head><body>\n\
       <h1>500 Internal Server Error</h1>\n\
       Server got itself in trouble\n\
       </body></html>\n" )
    (Json_api.error
       ~request:(req [ ("Accept", "text/html,*/*") ])
       Json_api.Internal_server_error)

let decode () =
  let ok text =
    match Json_api.decode_object ~max_bytes:64 text with
    | Ok _ -> true
    | Error `Invalid -> false
  in
  Alcotest.(check bool) "an object" true (ok {|{"a": 1}|});
  Alcotest.(check bool) "a list" false (ok "[]");
  Alcotest.(check bool)
    "over the bound" false
    (ok (Printf.sprintf {|{"a": "%s"}|} (String.make 80 'x')));
  Alcotest.(check bool) "not UTF-8" false (ok "{\"a\": \"\xff\"}");
  Alcotest.(check bool) "comment" false (ok {|{"a": 1} // x|})

(* A handler of [Json_api.respond_watching] that raises, over a real loopback
   connection through [Ws_http.run]. With the body read to its end the reply
   is written from the stream, out of [Route_handler.run]'s reach: the client
   still gets aiohttp's 500 and the end of the connection, never an end
   without a response. *)
let stream_raises () =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let net = Eio.Stdenv.net env in
  let clock =
    (Eio.Stdenv.clock env :> float Eio.Time.clock_ty Eio.Resource.t)
  in
  let socket =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:4 net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, 0))
  in
  let port =
    match Eio.Net.listening_addr socket with
    | `Tcp (_, p) -> p
    | `Unix _ -> assert false
  in
  let calls = ref 0 in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Ws_http.run ~clock socket
        ~body_mode:(fun _ -> Ws_http.Streamed { max = 1024 })
        ~on_error:(fun e ->
          Printf.eprintf "server: %s\n%!" (Printexc.to_string e))
        (fun _ _ request body ->
          match Json_api.read_body ~cap:64 body with
          | Error `Unreadable -> Ws_http.respond ~status:`Bad_request ""
          | Ok body ->
              Json_api.respond_watching ~request body (fun ~disconnected:_ ->
                  incr calls;
                  failwith "backend failed")));
  let exchange accept =
    let flow =
      Eio.Net.connect ~sw net (`Tcp (Eio.Net.Ipaddr.V4.loopback, port))
    in
    Eio.Flow.copy_string
      (Printf.sprintf
         "POST /api/projects/artifacts/v1 HTTP/1.1\r\n\
          Host: x\r\n\
          %sContent-Length: 2\r\n\
          \r\n\
          {}"
         accept)
      flow;
    let all = Eio.Buf_read.(take_all (of_flow ~max_size:65536 flow)) in
    Eio.Flow.close flow;
    all
  in
  let starts_with p s =
    String.length s >= String.length p && String.sub s 0 (String.length p) = p
  in
  let contains sub s =
    let n = String.length sub in
    let rec go i =
      i + n <= String.length s && (String.sub s i n = sub || go (i + 1))
    in
    go 0
  in
  let plain = exchange "" in
  Alcotest.(check int) "the handler ran" 1 !calls;
  Alcotest.(check bool)
    ("a 500: " ^ String.escaped plain)
    true
    (starts_with "HTTP/1.1 500 Internal Server Error\r\n" plain);
  Alcotest.(check bool)
    "the connection closes" true
    (contains "\r\nConnection: close\r\n" plain);
  Alcotest.(check bool)
    "aiohttp's body" true
    (contains
       "\r\n\r\n500 Internal Server Error\n\nServer got itself in trouble" plain);
  let html = exchange "Accept: text/html\r\n" in
  Alcotest.(check int) "the handler ran again" 2 !calls;
  Alcotest.(check bool)
    "a 500 page for a browser" true
    (starts_with "HTTP/1.1 500 " html
    && contains "<h1>500 Internal Server Error</h1>" html)
(* Python's int(str) on the inputs the vectors send *)
let python_int () =
  let check text expected =
    Alcotest.(check (option int))
      (Printf.sprintf "int(%S)" text)
      expected
      (G2_routes.python_int text)
  in
  check "12" (Some 12);
  check " 12\t" (Some 12);
  check "+3" (Some 3);
  check "-3" (Some (-3));
  check "1_000" (Some 1000);
  check "1__0" None;
  check "_1" None;
  check "1_" None;
  check "" None;
  check "-" None;
  check "1.0" None;
  check "0x10" None;
  check "99999999999999999999999" (Some max_int);
  check "-99999999999999999999999" (Some min_int);
  Alcotest.(check bool) "NAME_RE" true (G2_routes.valid_name "a-B_9");
  Alcotest.(check bool)
    "NAME_RE length" false
    (G2_routes.valid_name (String.make 49 'a'));
  Alcotest.(check bool) "NAME_RE escape" false (G2_routes.valid_name "a%2Fb")

(* json.dumps of paths, a byte that is not UTF-8 escaped as surrogateescape
   decodes it *)
let json_strings () =
  Alcotest.(check string)
    "json.dumps" {|["/a/\u00e9\"x\"", "/b/\udcff\ud83d\ude00\u007f"]|}
    (G6_routes.json_strings
       [ "/a/\xc3\xa9\"x\""; "/b/\xff\xf0\x9f\x98\x80\x7f" ]);
  Alcotest.(check string) "empty" "[]" (G6_routes.json_strings [])

let artifact_change_notices () =
  let notified = ref 0 in
  let t = Artifact_changes.create ~notify:(fun () -> incr notified) in
  let row session created revision =
    `Assoc [ "session", session; "created", created; "revision", `Int revision ] in
  let check label expected =
    Alcotest.(check string) label (Yojson.Safe.to_string (`List expected))
      (Yojson.Safe.to_string (Artifact_changes.to_json t)) in
  check "nothing changed" [];
  Artifact_changes.session t ~name:"a" ~created:1.;
  Artifact_changes.session t ~name:"a" ~created:2.;
  Artifact_changes.session t ~name:"a" ~created:1.;
  check "one row for each incarnation"
    [ row (`String "a") (`Float 1.) 3; row (`String "a") (`Float 2.) 2 ];
  Artifact_changes.all t;
  check "a revocation concerns every session" [ row `Null `Null 4 ];
  for n = 1 to 65 do Artifact_changes.session t ~name:(string_of_int n) ~created:1. done;
  (match Artifact_changes.to_json t with
   | `List (first :: rest) ->
       Alcotest.(check int) "bounded" 64 (List.length rest);
       Alcotest.(check bool) "a dropped notice reaches everyone" true
         (first = row `Null `Null 5)
   | _ -> Alcotest.fail "notices");
  Alcotest.(check int) "each change notifies" 69 !notified

let unrecorded_artifacts () =
  let notified = ref 0 in
  let t = Artifact_changes.create ~notify:(fun () -> incr notified) in
  let row session created at =
    `Assoc [ "session", `String session; "created", `Float created; "at", `Float at ] in
  let check label expected =
    Alcotest.(check string) label (Yojson.Safe.to_string (`List expected))
      (Yojson.Safe.to_string (Artifact_changes.unrecorded_to_json t)) in
  check "none" [];
  Artifact_changes.unrecorded t ~name:"a" ~created:1. ~at:10.;
  Artifact_changes.unrecorded t ~name:"a" ~created:2. ~at:11.;
  Artifact_changes.unrecorded t ~name:"a" ~created:1. ~at:12.;
  check "the latest time of each incarnation" [ row "a" 1. 12.; row "a" 2. 11. ];
  Alcotest.(check string) "the catalogue is not announced as changed" "[]"
    (Yojson.Safe.to_string (Artifact_changes.to_json t));
  Artifact_changes.all t;
  check "a revocation keeps them" [ row "a" 1. 12.; row "a" 2. 11. ];
  for n = 1 to 64 do
    Artifact_changes.unrecorded t ~name:(string_of_int n) ~created:1. ~at:13.
  done;
  (match Artifact_changes.unrecorded_to_json t with
   | `List rows ->
       Alcotest.(check int) "bounded" 64 (List.length rows);
       Alcotest.(check bool) "newest first" true (List.hd rows = row "64" 1. 13.)
   | _ -> Alcotest.fail "rows");
  Alcotest.(check int) "each one notifies" 68 !notified

let control_delivery () =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio.Stdenv.clock env in
  let opens = ref [] in
  let blocked, unblock = Eio.Promise.create () in
  let control = Control_events.start ~sw ~clock
      [ "opens", (fun () -> Some (`List !opens));
        "agentMailConsent", (fun () -> Eio.Promise.await blocked; Some (`List [])) ] in
  let subscribe () =
    let server, client = Eio_unix.Net.socketpair_stream ~sw () in
    Eio.Fiber.fork ~sw (fun () ->
      Eio.Buf_write.with_flow server (fun output ->
        ignore (Ws_conn.serve ~clock Ws_conn.default_config
          ~input:(Eio.Buf_read.of_flow ~max_size:1024 server) ~output
          ~shutdown:(fun direction -> Eio.Flow.shutdown server
            (direction :> Eio.Flow.shutdown_command)) (Control_events.serve control))));
    client, Eio.Buf_read.of_flow ~max_size:1024 client
  in
  let instance = ref None in
  let next_field reader name expected =
    Alcotest.(check char) "text frame" (Char.chr 129) (Eio.Buf_read.any_char reader);
    let len = Char.code (Eio.Buf_read.any_char reader) in
    let snapshot = Yojson.Safe.from_string (Eio.Buf_read.take len reader) in
    let field k = Yojson.Safe.Util.member k snapshot in
    let id = Yojson.Safe.Util.to_string (field "instance") in
    Alcotest.(check int) "128-bit process identifier in hex" 32 (String.length id);
    Option.iter (fun expected -> Alcotest.(check string) "same instance" expected id) !instance;
    instance := Some id;
    Alcotest.(check string) "control snapshot" "control" (Yojson.Safe.Util.to_string (field "type"));
    Alcotest.(check bool) ("current " ^ name) true (field name = expected)
  in
  let next reader = next_field reader "opens" (`List !opens) in
  Eio.Time.with_timeout_exn clock 5. (fun () ->
    let socket1, first = subscribe () in
    next first;
    let socket2, second = subscribe () in
    next second;
    opens := [ `Int 7 ];
    Control_events.notify control;
    (* The mail reader is still waiting. Both pages must get the new open. *)
    next first;
    next second;
    (* A withdrawal made outside the HTTP write handlers is reconciled for
       both pages without an inventory response or another client message. *)
    opens := [];
    next first;
    next second;
    Eio.Promise.resolve unblock ();
    next_field first "agentMailConsent" (`List []);
    next_field second "agentMailConsent" (`List []);
    Eio.Flow.shutdown socket1 `Send;
    Eio.Flow.shutdown socket2 `Send)

let () =
  Alcotest.run "native_routes"
    [
      ( "table",
        [
          Alcotest.test_case "artifact change notices" `Quick artifact_change_notices;
          Alcotest.test_case "unrecorded artifacts" `Quick unrecorded_artifacts;
          Alcotest.test_case "control delivery to current and joining pages" `Quick control_delivery;
          Alcotest.test_case "every registry route once" `Quick every_route_once;
          Alcotest.test_case "native set is the cutover list" `Quick native_set;
          Alcotest.test_case "the rest is forwarded" `Quick rest_forwarded;
          Alcotest.test_case "no native route by default" `Quick none_native;
          Alcotest.test_case "a route bound twice is refused" `Quick
            refused_twice;
        ] );
      ( "host request",
        [
          Alcotest.test_case "judgement" `Quick judge;
          Alcotest.test_case "exchange" `Quick request;
          Alcotest.test_case "timeout" `Quick request_timeout;
        ] );
      ( "arguments",
        [
          Alcotest.test_case "int and names" `Quick python_int;
          Alcotest.test_case "document paths" `Quick json_strings;
        ] );
      ( "json api",
        [
          Alcotest.test_case "errors" `Quick errors;
          Alcotest.test_case "decode" `Quick decode;
          Alcotest.test_case "a handler that raises in the stream" `Quick
            stream_raises;
        ] );
    ]
