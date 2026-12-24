(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Store = Mesh_watch_store
module Watch = Mesh_watch_dispatch
module Identity = Mesh_mail_ids.Identity
module Runtime = Forge_watch_runtime
module J = Yojson.Safe
module U = J.Util

let ok = function
  | Ok x -> x
  | Error _ -> Alcotest.fail "expected watch store success"

let ok_string = function Ok x -> x | Error error -> Alcotest.fail error

let poll_schedule () =
  let items = List.init 40 Fun.id in
  Alcotest.(check (list (list int))) "sweep chunks are bounded and ordered"
    [ List.init 16 Fun.id; List.init 16 (fun i -> i + 16); [ 32; 33; 34; 35; 36; 37; 38; 39 ] ]
    (Runtime.poll_batches ~compare:Int.compare items);
  let deadline item = if item = 39 || item = 2 then 60. else 120. in
  let compare a b = Float.compare (deadline a) (deadline b) in
  let prioritized = Runtime.poll_batches ~compare items in
  Alcotest.(check (list int)) "oldest deadlines come first"
    [ 2; 39 ]
    (List.take 2 (List.hd prioritized))

let poll_host_order () =
  Eio_main.run (fun _ ->
      let scarce_reads = ref [] and ordinary_active = ref 0 in
      let ordinary_overlap = ref false in
      let serialized_host = function
        | `Oldest | `Newest -> Some "scarce.example"
        | `Ordinary -> None
      in
      let poll = function
        | `Oldest ->
            (* Authorization can yield before the outbound transport lock. *)
            Eio.Fiber.yield ();
            scarce_reads := "oldest" :: !scarce_reads
        | `Newest -> scarce_reads := "newest" :: !scarce_reads
        | `Ordinary ->
            incr ordinary_active;
            if !ordinary_active = 2 then ordinary_overlap := true;
            Eio.Fiber.yield ();
            decr ordinary_active
      in
      Runtime.iter_poll_batch ~serialized_host poll
        [ `Oldest; `Ordinary; `Newest; `Ordinary ];
      Alcotest.(check (list string)) "scarce host retains deadline order"
        [ "oldest"; "newest" ] (List.rev !scarce_reads);
      Alcotest.(check bool) "ordinary reads can overlap" true !ordinary_overlap)

let identity ?(agent = "codex") created =
  Identity.of_json
    (`Assoc
       [
         ("id", `String "agent");
         ("agent", `String agent);
         ("created", `Int created);
       ])
  |> Option.get

let listed ~created ~nonce =
  `List
    [
      `Assoc
        [
          ("name", `String "agent");
          ("pid", `Int 1);
          ("cwd", `String "/");
          ("created", `Int created);
          ("activity", `Int created);
          ("attached", `Int 0);
          ( "meta",
            `Assoc [ ("agent", `String "codex"); ("nonce", `String nonce) ] );
        ];
    ]

let serve_host ~sw ~net path ~listing =
  let socket =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:8 net (`Unix path)
  in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Eio.Net.run_server socket ~on_error:raise (fun flow _ ->
          let buf = Eio.Buf_read.of_flow ~max_size:65536 flow in
          (* A client that closes before or during the header (a probe, or
             mesh-web at SIGTERM) sent no request: nothing to answer. *)
          match Eio.Buf_read.take 5 buf with
          | exception End_of_file -> ()
          | header ->
          let length = String.get_int32_be header 1 |> Int32.to_int in
          let request = Eio.Buf_read.take length buf |> J.from_string in
          Alcotest.(check string)
            "PTY operation" "list"
            (U.member "op" request |> U.to_string);
          Eio.Flow.copy_string
            (Mesh_wire.encode { kind = 'C'; payload = J.to_string !listing })
            flow))

let serve_http ~sw ~net ~clock auth =
  let socket =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:8 net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, 0))
  in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Ws_http.run ~clock socket ~on_error:raise
        (fun connection ((_, peer), _) request body ->
          match
            Front_auth.admit auth ~peer:(Front_peer.of_sockaddr peer) request
          with
          | Error refusal -> Front_auth.refusal refusal
          | Ok pass -> (
              match Front_auth.action pass with
              | Front_auth.Native handler ->
                  Route_handler.run handler { connection; request; body }
              | _ -> Alcotest.fail "Forge watch route was not bound")));
  Eio.Net.listening_addr socket

let http ~sw ~net ~clock sockaddr message =
  Eio.Time.with_timeout_exn clock 10. @@ fun () ->
  let flow = Eio.Net.connect ~sw net sockaddr in
  Fun.protect
    ~finally:(fun () -> Eio.Flow.close flow)
    (fun () ->
      Eio.Flow.copy_string message flow;
      let buf = Eio.Buf_read.of_flow ~max_size:65536 flow in
      let status = Eio.Buf_read.line buf in
      let rec skip_headers () =
        if Eio.Buf_read.line buf <> "" then skip_headers ()
      in
      skip_headers ();
      let code =
        List.nth (String.split_on_char ' ' status) 1 |> int_of_string
      in
      (code, Eio.Buf_read.take_all buf))

let request ~sw ~net ~clock sockaddr authorization fields =
  let body = J.to_string (`Assoc fields) in
  let authorization =
    match authorization with
    | None -> ""
    | Some value -> "Authorization: " ^ value ^ "\r\n"
  in
  http ~sw ~net ~clock sockaddr
    (Printf.sprintf
       "POST /api/forge-watch/@self HTTP/1.1\r\nHost: localhost\r\n%sConnection: close\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s"
       authorization (String.length body) body)

let with_directory f =
  let dir = Test_scratch.private_directory "fw-" in
  let rec remove path =
    match Unix.lstat path with
    | { st_kind = Unix.S_DIR; _ } ->
        Array.iter
          (fun name -> remove (Filename.concat path name))
          (Sys.readdir path);
        Unix.rmdir path
    | _ -> Unix.unlink path
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ()
  in
  Fun.protect ~finally:(fun () -> remove dir) (fun () -> f dir)

let issue master ~nonce =
  Mesh_server_auth.Master_token.session_token_issue master ~name:"agent" ~nonce

let old_nonce = String.make 32 'a'
let new_nonce = String.make 32 'b'

let with_front f =
  with_directory @@ fun dir ->
  let raw_master = String.make 40 'x' in
  let master = ok (Mesh_server_auth.Master_token.of_file_text raw_master) in
  let port_dir = Filename.concat dir "session-mesh" in
  Unix.mkdir port_dir 0o700;
  Out_channel.with_open_bin (Filename.concat dir "token") (fun out ->
      output_string out raw_master);
  let config =
    match
      Front_env.read ~getenv:(function
        | "MESH_RUNTIME_DIR" | "MESH_CONF_DIR" -> Some dir
        | _ -> None)
    with
    | Ok value -> value
    | Error error -> Alcotest.fail (Front_env.error_message error)
  in
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let net = Eio.Stdenv.net env in
  let listing = ref (listed ~created:1 ~nonce:old_nonce) in
  let mail =
    Mesh_agent_mail.create
      {
        file = Filename.concat dir "mail.json";
        now = Unix.gettimeofday;
        token = Mesh_agent_mail.default_token;
        offers = (fun () -> None);
      }
  in
  let backend_identity =
    {
      G4_routes.host = (fun _ -> Host_request.Reply !listing);
      mail;
      blocking = (fun f -> f ());
    }
  in
  serve_host ~sw ~net config.pty_socket ~listing;
  f ~dir ~raw_master ~master ~config ~env ~sw ~listing ~backend_identity

let serve_backend ~env ~sw config backend =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  let static = Static_policy.root config.Front_env.conf_dir |> ok_string in
  let module Info = Mesh_connector_host.Session_info in
  let providers = Info.register Info.empty (Forge_watch_runtime.session_info backend) in
  let info = Session_info_route.route ~host:backend.Forge_watch_route.identity.host providers in
  let auth =
    Front_auth.create ~net ~clock ~static
      ~native:(info :: Forge_watch_route.routes backend)
      config
    |> ok_string
  in
  serve_http ~sw ~net ~clock auth

let assert_scoped ~request ~allowed denied =
  let calls = ref [] in
  let transport ~meth:_ ~url ~headers:_ ~body:_ =
    calls := url :: !calls;
    Ok "called"
  in
  let execute = Forge_watch_runtime.scoped_execute ~request transport in
  List.iter
    (fun url ->
      Alcotest.(check bool)
        "configured API path reaches the transport" true
        (Result.is_ok (execute ~meth:"GET" ~url ~headers:[] ~body:None)))
    allowed;
  List.iter
    (fun (meth, url, body) ->
      Alcotest.(check bool)
        "foreign operation is refused" true
        (Result.is_error (execute ~meth ~url ~headers:[] ~body)))
    denied;
  Alcotest.(check (list string))
    "only configured API calls reached the transport" allowed (List.rev !calls)

let scoped_transport () =
  let get url = ("GET", url, None) in
  let github = "https://api.github.com/repos/team/repo/pulls/17" in
  let page = "?per_page=100&page=1" in
  assert_scoped ~request:"https://github.com/team/repo/pull/17"
    ~allowed:[ github; github ^ "/reviews" ^ page ]
    [
      get "https://other.invalid/repos/team/repo/pulls/17";
      get "https://api.github.com/repos/other/repo/pulls/17";
      get "https://api.github.com/repos/team/repo/pulls/18";
      get (github ^ "/../../issues");
      get (github ^ "/reviews" ^ page ^ "&page=2");
      get (github ^ "/reviews?per_page=100&page=101");
      ("POST", github, None);
      ("GET", github, Some "body");
    ];
  let gitlab =
    "https://gitlab.example/api/v4/projects/group%2Fsub%2Frepo/merge_requests/3"
  in
  assert_scoped
    ~request:"https://gitlab.example/group/sub/repo/-/merge_requests/3"
    ~allowed:[ gitlab; gitlab ^ "/discussions" ^ page; gitlab ^ "/approvals"; gitlab ^ "/pipelines" ^ page ]
    [
      get
        "https://gitlab.example/api/v4/projects/group/sub/repo/merge_requests/3";
      get
        "https://gitlab.example/api/v4/projects/group%2Fsub%2Fother/merge_requests/3";
      get
        "https://gitlab.example/api/v4/projects/group%2Fsub%2Frepo/merge_requests/4";
      get (gitlab ^ "/approvals" ^ page);
      get (gitlab ^ "/pipelines");
      get (gitlab ^ "/../pipelines" ^ page);
      get ("https://gitlab.example/api/v4/projects/group%2Fsub%2Frepo/pipelines" ^ page);
    ]

let scoped_standalone () =
  let get url = ("GET", url, None) in
  let page = "?per_page=100&page=1" in
  let gh = "https://api.github.com/repos/team/repo" in
  let gl = "https://gitlab.example/api/v4/projects/group%2Frepo" in
  List.iter (fun (request, detail, paged, denied) ->
    assert_scoped ~request ~allowed:(detail :: List.map (fun path -> detail ^ path ^ page) paged)
      (List.map get (denied @ [ detail ^ page; detail ^ "1" ])))
    [ "https://github.com/team/repo/issues/7", gh ^ "/issues/7", [ "/comments"; "/events" ], [ gh ^ "/pulls/7" ];
      "https://github.com/team/repo/actions/runs/7", gh ^ "/actions/runs/7", [], [ gh ^ "/actions/runs"; gh ^ "/issues/7" ];
      "https://gitlab.example/group/repo/-/issues/7", gl ^ "/issues/7", [ "/notes"; "/resource_state_events" ], [ gl ^ "/merge_requests/7" ];
      "https://gitlab.example/group/repo/-/pipelines/7", gl ^ "/pipelines/7", [], [ gl ^ "/pipelines"; gl ^ "/issues/7" ] ];
  assert_scoped ~request:"https://gitlab.com/team/repo/issues/7" ~allowed:[]
    [ get "https://gitlab.com/api/v3/repos/team/repo/issues/7" ];
  assert_scoped ~request:"https://github.com/team/repo/-/pipelines/7" ~allowed:[]
    [ get "https://github.com/api/v4/projects/team%2Frepo/pipelines/7" ]

let scoped_workflows () =
  let repo = "https://api.github.com/repos/team/repo" in
  let detail = repo ^ "/pulls/17" in
  let head = String.make 40 'a' and new_head = String.make 40 'b' in
  let runs repo sha =
    repo ^ "/actions/runs?head_sha=" ^ sha ^ "&per_page=100&page=1"
  in
  let response_head = ref head and calls = ref [] in
  let transport ~meth:_ ~url ~headers:_ ~body:_ =
    calls := !calls @ [ url ];
    if url = detail then Ok (Printf.sprintf {|{"head":{"sha":%S}}|} !response_head)
    else Ok "{}"
  in
  let connect () =
    Forge_watch_runtime.scoped_execute ~request:"https://github.com/team/repo/pull/17" transport
  in
  let read execute url = Result.is_ok (execute ~meth:"GET" ~url ~headers:[] ~body:None) in
  let check expect label url execute = Alcotest.(check bool) label expect (read execute url) in
  let execute = connect () in
  check false "no workflow is authorized before reading PR details" (runs repo head) execute;
  check true "authorized PR detail" detail execute;
  check false "another valid SHA still cannot be read" (runs repo new_head) execute;
  check false "the same SHA in another repository is refused"
    (runs "https://api.github.com/repos/other/repo" head) execute;
  check false "unfiltered workflow listing is refused" (repo ^ "/actions/runs?per_page=100&page=1") execute;
  check false "additional filters are refused" (runs repo head ^ "&event=push") execute;
  check false "duplicate head filters are refused" (runs repo head ^ "&head_sha=" ^ head) execute;
  check true "only the head returned by the PR can be read" (runs repo head) execute;
  check false "a new read scope has no remembered SHA" (runs repo head) (connect ());
  response_head := new_head;
  check true "re-read authorized PR detail" detail execute;
  check false "a fetched newer head replaces the earlier SHA" (runs repo head) execute;
  check true "new head is available" (runs repo new_head) execute;
  response_head := "bad-head";
  check true "malformed head still permits the PR detail" detail execute;
  check false "malformed head cannot retain a previous SHA" (runs repo new_head) execute;
  Alcotest.(check (list string)) "only intended GETs reach the transport"
    [ detail; runs repo head; detail; runs repo new_head; detail ] !calls

let with_mcp binary ~env address token f =
  let port =
    match address with
    | `Tcp (_, port) -> port
    | `Unix _ -> Alcotest.fail "expected TCP"
  in
  let clock = Eio.Stdenv.clock env in
  Eio.Switch.run @@ fun sw ->
  let manager = Eio.Stdenv.process_mgr env in
  let child_in, input = Eio.Process.pipe ~sw manager in
  let output, child_out = Eio.Process.pipe ~sw manager in
  let process =
    Eio.Process.spawn ~sw manager ~stdin:child_in ~stdout:child_out
      ~env:
        [| "MESH_SESSION_TOKEN=" ^ token; "MESH_PORT=" ^ string_of_int port |]
      [ binary ]
  in
  Eio.Flow.close child_in;
  Eio.Flow.close child_out;
  let output = Eio.Buf_read.of_flow ~max_size:65536 output in
  let send fields =
    Eio.Flow.copy_string
      (J.to_string (`Assoc (("jsonrpc", `String "2.0") :: fields)) ^ "\n")
      input
  in
  let next_id = ref 0 in
  let rpc meth params =
    incr next_id;
    let id = `Int !next_id in
    send [ ("method", `String meth); ("id", id); ("params", `Assoc params) ];
    let reply =
      Eio.Time.with_timeout_exn clock 10. (fun () ->
          Eio.Buf_read.line output |> J.from_string)
    in
    Alcotest.(check string)
      "MCP response ID" (J.to_string id)
      (U.member "id" reply |> J.to_string);
    match U.member "result" reply with
    | `Assoc _ as result -> result
    | _ ->
        Alcotest.failf "no result for MCP method %s: %s" meth
          (J.to_string reply)
  in
  ignore
    (rpc "initialize"
       [
         ("protocolVersion", `String "2025-06-18");
         ("capabilities", `Assoc []);
         ( "clientInfo",
           `Assoc
             [ ("name", `String "forge-watch-test"); ("version", `String "1") ]
         );
       ]);
  send
    [ ("method", `String "notifications/initialized"); ("params", `Assoc []) ];
  let result = f rpc in
  Eio.Flow.close input;
  (match
     Eio.Time.with_timeout_exn clock 10. (fun () -> Eio.Process.await process)
   with
  | `Exited 0 -> ()
  | _ -> Alcotest.fail "MCP process did not exit cleanly");
  result

let discover_watch rpc =
  rpc "tools/list" [] |> U.member "tools" |> U.to_list
  |> List.exists (fun tool -> U.member "name" tool = `String "watch")

let watch_call rpc action fields =
  let result =
    rpc "tools/call"
      [
        ("name", `String "watch");
        ( "arguments",
          `Assoc [ ("action", `String action); ("arguments", `Assoc fields) ] );
      ]
  in
  if U.member "isError" result = `Bool true then
    Alcotest.failf "watch.%s failed: %s" action (J.to_string result);
  U.member "structuredContent" result

let reports_storage_limit () =
  with_directory @@ fun dir ->
  let store = Store.open_store (Filename.concat dir "watch.sqlite3") |> ok in
  Fun.protect ~finally:(fun () -> Store.close store) @@ fun () ->
  let recipient = identity 1 in
  ignore (Store.request store ~recipient ~binding:"scope" ~auto:true ~now:1. |> ok);
  let watch =
    Store.register store ~recipient ~binding:"scope" ~baseline:[] |> ok
  in
  let sub = List.hd (Store.subscriptions store |> ok) in
  let events =
    List.init 20_001 (fun n ->
        { Store.key = string_of_int n; text = "incoming" })
  in
  ok
    (Store.observe store watch
       [ { Store.key = "previous"; text = "retained" } ]);
  ok (Store.decide_notices store watch ~allow:true);
  let hooks =
    {
      Watch.blocking = (fun f -> f ());
      authorize = (fun ~recipient:_ ~binding:_ -> true);
      read = (fun ~recipient:_ ~binding:_ -> Ok { Watch.events; display_title = None; activity = None; signals = [] });
      deliver =
        (fun sub delivery ->
          if Store.accept_notice store sub.watch delivery |> ok then
            Watch.Accepted
          else Watch.Not_delivered);
      receipt = (fun _ _ -> Watch.Unknown);
    }
  in
  let logs = ref [] in
  let report =
    Forge_watch_runtime.poll_reporter ~log:(fun entry -> logs := entry :: !logs)
  in
  let result = Watch.poll hooks store sub in
  match result with
  | Error (Watch.Storage Store.Limit) ->
      report sub (`Completed result);
      report sub (`Completed result);
      Alcotest.(check (list string))
        "limit is visible without repeating the same warning"
        [
          "mesh-web: forge watch " ^ Store.id watch
          ^ ": event history limit reached; watch stopped";
        ]
        !logs;
      Alcotest.(check (list string))
        "earlier accepted event is delivered while the poll fails, then the \
         agent is told the watch stopped"
        [ "retained"; Store.limit_notice_text "scope" ]
        (List.map
           (fun d -> d.Store.event.text)
           (Store.notices store ~recipient |> ok));
      Alcotest.(check int)
        "the watch is stopped" 0
        (List.length (Store.subscriptions store |> ok))
  | _ -> Alcotest.fail "overflowing poll must report storage limit"

let private_write path data =
  Out_channel.with_open_gen [ Open_wronly; Open_creat; Open_trunc; Open_binary ]
    0o600 path (fun output -> Out_channel.output_string output data)

type forge = Github | Gitlab
type phase = Baseline | Dropped_page | New_events | Withdrawn

let downstream_fixture forge ~phase ~withdraw =
  let request, details, comments, transitions, label =
    match forge with
    | Github ->
        let api = "https://api.github.com/repos/team/repo" in
        let details = api ^ "/pulls/17" in
        ( "https://github.com/team/repo/pull/17",
          details,
          api ^ "/issues/17/comments",
          api ^ "/issues/17/events",
          "#issuecomment-101" )
    | Gitlab ->
        let api =
          "https://gitlab.example/api/v4/projects/group%2Fsub%2Frepo/merge_requests/3"
        in
        ( "https://gitlab.example/group/sub/repo/-/merge_requests/3",
          api,
          api ^ "/discussions",
          api ^ "/resource_state_events",
          "#note_101" )
  in
  let page n = "?per_page=100&page=" ^ string_of_int n in
  let event id fields =
    `Assoc
      (("id", `Int id)
      :: ("created_at", `String "2026-01-01T10:00:00Z")
      :: fields)
  in
  let comment id =
    match forge with
    | Github -> event id []
    | Gitlab ->
        `Assoc [ ("notes", `List [ event id [ ("system", `Bool false) ] ]) ]
  in
  let called = ref [] in
  (* GitHub: every pull request of team/repo reads as #17 *)
  let as_scripted url =
    match forge with
    | Gitlab -> url
    | Github ->
        let rec number = function
          | (("pulls" | "issues") as kind) :: n :: rest when int_of_string_opt n <> None ->
              kind :: "17" :: number rest
          | part :: rest -> part :: number rest
          | [] -> []
        in
        String.concat "/" (number (String.split_on_char '/' url))
  in
  let read ~meth ~url ~headers:_ ~body:_ =
    called := url :: !called;
    let url = as_scripted url in
    Alcotest.(check string) "only GET leaves the connector" "GET" meth;
    let merged = !phase <> Baseline in
    let title = `String (if merged then "Reviewed <change>" else "Initial title") in
    let data =
      if url = details then
        Ok
          (match forge with
          | Github ->
              `Assoc
                [
                  ("state", `String (if merged then "closed" else "open"));
                  ("merged", `Bool merged); ("title", title);
                ]
          | Gitlab ->
              `Assoc
                [ ("state", `String (if merged then "merged" else "opened")); ("title", title) ])
      else if url = comments ^ page 1 then
        Ok (`List (List.init 100 (fun i -> comment (i + 1))))
      else if url = comments ^ page 2 then (
        match !phase with
        | Baseline -> Ok (`List [])
        | Dropped_page -> Error "scripted pagination outage"
        | New_events -> Ok (`List [ comment 101 ])
        | Withdrawn ->
            withdraw ();
            Ok (`List [ comment 101; comment 102 ]))
      else if url = transitions ^ page 1 then
        let kind = match forge with Github -> "event" | Gitlab -> "state" in
        Ok
          (`List
             (if merged then [ event 200 [ (kind, `String "merged") ] ] else []))
      else if
        forge = Github
        && List.mem url
             [ details ^ "/comments" ^ page 1; details ^ "/reviews" ^ page 1 ]
      then Ok (`List [])
      else if forge = Gitlab && List.mem url [ details ^ "/approvals"; details ^ "/pipelines" ^ page 1 ] then
        Error "optional fixture stream unavailable"
      else Alcotest.failf "unexpected local connector request %s" url
    in
    Result.map J.to_string data
  in
  (request, request ^ label, comments ^ page 2, called, read)


(* ------------------------------------------------------------ fixtures *)

let private_directory path =
  match Unix.mkdir path 0o700 with
  | () -> ()
  | exception Unix.Unix_error (Unix.EEXIST, _, _) -> ()

(* <conf>/forge-watch/tokens/, the directory that enables forge watch *)
let tokens_of dir =
  private_directory (Filename.concat dir "forge-watch");
  let tokens = Runtime.tokens_dir dir in
  private_directory tokens;
  tokens

let poll_quota_ties () =
  with_front
  @@ fun ~dir ~raw_master:_ ~master:_ ~config:_ ~env ~sw ~listing:_ ~backend_identity ->
  private_write (Filename.concat (tokens_of dir) "github.com") "fixture";
  let now = ref 0. and calls = ref [] in
  let send ~meth:_ ~url ~headers:_ ~body:_ =
    calls := Uri.path (Uri.of_string url) :: !calls;
    let header = function
      | "x-ratelimit-limit" -> Some "2"
      | "x-ratelimit-remaining" -> Some "1"
      | "x-ratelimit-reset" -> Some (string_of_int (int_of_float !now + 3600))
      | _ -> None
    in
    Ok (200, header, {|{"state":"open","merged":false,"title":"Fixture"}|})
  in
  let now_value () = !now in
  let execute, with_read, is_serialized =
    Forge_watch_http.wrap ~on_send:Runtime.note_poll_send ~now:now_value send
  in
  let backend, poll =
    Runtime.prepare ~now:now_value ~sw ~clock:(Eio.Stdenv.clock env) ~conf_dir:dir
      ~identity:backend_identity ~wake:None ~execute ~with_read ~is_serialized ()
    |> ok_string
  in
  let store = backend.Forge_watch_route.store and recipient = identity 1 in
  List.iter
    (fun number ->
      let binding = Printf.sprintf "https://github.com/team/repo/pull/%d" number in
      ignore (ok (Store.request store ~recipient ~binding ~auto:true ~now:!now));
      ignore (ok (Store.register store ~recipient ~binding ~baseline:[])))
    [ 17; 18 ];
  let deadlines () =
    ok (Store.subscriptions store)
    |> List.map (fun (sub : Store.subscription) -> sub.next_poll)
  in
  let first = "/repos/team/repo/pulls/17" and second = "/repos/team/repo/pulls/18" in
  for minute = 0 to 120 do
    now := float_of_int (minute * 60);
    poll ();
    let expected =
      if minute < 60 then [ first ]
      else if minute < 120 then [ first; second ]
      else [ first; second; first ]
    in
    Alcotest.(check (list string)) "only one request per window, with turns rotating"
      expected (List.rev !calls);
    Alcotest.(check (list (float 0.))) "partial snapshots keep both watches overdue"
      [ 0.; 0. ] (deadlines ())
  done

let cookie master =
  Mesh_server_auth.Master_token.cookie_value master
    (Option.get (Mesh_generation.parse "0"))

(* A POST of the owner's browser (its cookie) or of another caller. *)
let owner_post ~sw ~env ~credential ?origin ?(content_type = "application/json") address path body =
  let credential =
    match credential with
    | `Cookie master -> "Cookie: mesh_auth=" ^ cookie master ^ "\r\n"
    | `Session token -> "Authorization: MeshSession " ^ token ^ "\r\n"
    | `Nothing -> ""
  in
  let origin =
    match origin with None -> "" | Some value -> "Origin: " ^ value ^ "\r\n"
  in
  http ~sw ~net:(Eio.Stdenv.net env) ~clock:(Eio.Stdenv.clock env) address
    (Printf.sprintf
       "POST %s HTTP/1.1\r\nHost: localhost\r\n%s%sConnection: close\r\n\
        Content-Type: %s\r\nContent-Length: %d\r\n\r\n%s"
       path credential origin content_type (String.length body) body)

let decision_path id = "/api/forge-watch/requests/" ^ id ^ "/decision"
let revoke_path id = "/api/forge-watch/grants/" ^ id ^ "/revoke"
let resume_path id = "/api/forge-watch/grants/" ^ id ^ "/resume"

let error_code (_, body) =
  match J.from_string body |> U.member "error" with
  | `String code -> code
  | _ -> "body: " ^ body

let pending_id (code, body) =
  Alcotest.(check int) "pending answer" 202 code;
  J.from_string body |> U.member "pending" |> U.member "id" |> U.to_string

let watch_id (code, body) =
  Alcotest.(check int) "watch answer" 200 code;
  J.from_string body |> U.member "watch_id" |> U.to_string

(* The background baseline after an approval: wait for the watch. *)
let await_watches clock store count =
  let rec wait n =
    if List.length (ok (Store.subscriptions store)) = count then ()
    else if n = 0 then Alcotest.failf "expected %d watches" count
    else (
      Eio.Time.sleep clock 0.01;
      wait (n - 1))
  in
  wait 500

let register_fields request =
  [ ("op", `String "register"); ("request", `String request) ]

let invalid_listing = `List [ `Assoc [ ("name", `String "agent") ] ]

let ignore_log _ = ()

type harness = {
  dir : string;
  config : Front_env.t;
  tokens : string;
  master : Mesh_server_auth.Master_token.t;
  env : Eio_unix.Stdenv.base;
  sw : Eio.Switch.t;
  listing : J.t ref;
  backend : Forge_watch_route.backend;
  poll_once : unit -> unit;
  address : Eio.Net.Sockaddr.stream;
  agent : (string * J.t) list -> int * string;  (** the first incarnation's token *)
  owner : string -> string -> int * string;
  calls : string list ref;
  phase : phase ref;
  request : string;
  logs : string list ref;
  on_withdraw : (unit -> unit) ref;  (** run while the last page is read *)
}

(* The runtime as mesh-web prepares it, over the scripted forge (GitHub
   request team/repo#17 by default) and a credential tokens/<host>. *)
let with_runtime ?(forge = Github) ?(auto_approve = Runtime.Off) ?(credential = true) ?renew f =
  with_front
  @@ fun ~dir ~raw_master:_ ~master ~config ~env ~sw ~listing ~backend_identity ->
  let tokens = tokens_of dir in
  let phase = ref Baseline in
  let revoke_in_flight = ref (fun () -> ()) in
  let url, _, _, calls, execute =
    downstream_fixture forge ~phase ~withdraw:(fun () -> !revoke_in_flight ())
  in
  let host = Option.get (Uri.host (Uri.of_string url)) in
  if credential then private_write (Filename.concat tokens host) "fixture\n";
  let logs = ref [] in
  let time = ref 0. in
  let backend, poll_once =
    Runtime.prepare ~now:(fun () -> !time) ~sw ~clock:(Eio.Stdenv.clock env) ~conf_dir:dir
      ~identity:backend_identity ~wake:None ~execute ~auto_approve ?renew
      ~log:(fun line -> logs := line :: !logs) ()
    |> ok_string
  in
  let address = serve_backend ~env ~sw config backend in
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  let agent = request ~sw ~net ~clock address (Some ("MeshSession " ^ issue master ~nonce:old_nonce)) in
  let owner path body = owner_post ~sw ~env ~credential:(`Cookie master) address path body in
  let poll_once () = time := !time +. 60.; poll_once () in
  f { dir; config; tokens; master; env; sw; listing; backend; poll_once; address; agent; owner;
      calls; phase; request = url; logs; on_withdraw = revoke_in_flight }

(* --------------------------------------------------------------- tests *)

(* AC-11, EC-1: the canonical binding, and no credential path outside
   tokens/ for a host without one. *)
let canonical_binding () =
  let check input expected =
    Alcotest.(check (option (pair string string)))
      input expected
      (Option.map
         (fun (r : Forge_watch_provider.request) -> (r.binding, r.host))
         (Forge_watch_provider.canonical input))
  in
  let pr = "https://github.com/example/project/pull/42" in
  check pr (Some (pr, "github.com"));
  List.iter (fun (url, host) -> check url (Some (url, host)))
    [ "https://github.com/example/project/issues/42", "github.com";
      "https://github.com/example/project/actions/runs/42", "github.com";
      "https://gitlab.example/group/sub/project/-/issues/42", "gitlab.example";
      "https://gitlab.example/group/sub/project/-/pipelines/42", "gitlab.example" ];
  check "https://GitHub.COM/example/project/pull/42/" (Some (pr, "github.com"));
  check "HTTPS://github.com/example/project/pull/42" (Some (pr, "github.com"));
  check "https://gitlab.example/group/sub/project/-/merge_requests/3/"
    (Some ("https://gitlab.example/group/sub/project/-/merge_requests/3", "gitlab.example"));
  List.iter
    (fun input -> check input None)
    [
      "";
      "http://github.com/example/project/pull/42";
      "https://127.0.0.1/example/project/pull/42";
      "https://10.0.0.1./example/project/pull/42";
      "https://0x7f000001/example/project/pull/42";
      "https://[::1]/example/project/pull/42";
      "https://github.com./example/project/pull/42";
      "https://github..com/example/project/pull/42";
      "https://../example/project/pull/42";
      "https://github.com:443/example/project/pull/42";
      "https://user" ^ "@github.com/example/project/pull/42";
      "https://user:secret" ^ "@github.com/example/project/pull/42";
      "https://github.com/example/project/pull/42?";
      "https://github.com/example/project/pull/42?tab=files";
      "https://github.com/example/project/pull/42#";
      "https://github.com/example/project/pull/42//";
      "https://github.com/example/../pull/42";
      "https://gitlab.com/example/project/issues/42";
      "https://gitlab.com/example/project/actions/runs/42";
      "https://gitlab.com/example/project/pull/42";
      "https://github.com/example/project/-/issues/42";
      "https://github.com/example/project/-/pipelines/42";
      "https://github.com/example/project/-/merge_requests/42";
      "https://github.com/example/project/pull/042";
      "https://-github.com/example/project/pull/42";
      "https://git_hub.com/example/project/pull/42";
      "https://github.com%2F..%2Fx/example/project/pull/42";
      "https://" ^ String.make 300 'a' ^ ".com/example/project/pull/42";
      "not a url";
    ];
  with_directory (fun dir ->
      let tokens = tokens_of dir in
      private_write (Filename.concat dir "forge-watch/outside") "secret";
      List.iter
        (fun host ->
          Alcotest.(check bool) (host ^ " has no credential") false
            (Runtime.credential ~tokens_dir:tokens ~account:None host);
          Alcotest.(check bool) (host ^ " reads no credential") true
            (Runtime.token ~tokens_dir:tokens ~account:None host = Error ()))
        [ "../outside"; ".."; "127.0.0.1"; "GitHub.com"; "github.com/x"; "" ])

(* EC-21, AC-10 (unit): the private file rules for a host credential and the
   directory that enables the feature. *)
let credential_files () =
  with_directory (fun dir ->
      Alcotest.(check bool) "no tokens directory: off" true
        (Result.is_error (Runtime.enablement (Runtime.tokens_dir dir)));
      let tokens = tokens_of dir in
      Alcotest.(check bool) "private tokens directory: on" true
        (Runtime.enablement tokens = Ok ());
      Unix.chmod tokens 0o770;
      Alcotest.(check bool) "group-writable directory: off" true
        (Result.is_error (Runtime.enablement tokens));
      Unix.chmod tokens 0o702;
      Alcotest.(check bool) "world-writable directory: off" true
        (Result.is_error (Runtime.enablement tokens));
      Unix.chmod tokens 0o755;
      Alcotest.(check bool) "readable by others but not writable: on" true
        (Runtime.enablement tokens = Ok ());
      Unix.chmod tokens 0o700;
      let link = Filename.concat dir "linked-tokens" in
      Unix.symlink tokens link;
      Alcotest.(check bool) "a link to a directory is not the directory" true
        (Result.is_error (Runtime.enablement link));
      let file = Filename.concat dir "token-file" in
      private_write file "x";
      Alcotest.(check bool) "a file is not a directory" true
        (Result.is_error (Runtime.enablement file));
      let path = Filename.concat tokens "github.com" in
      let token () = Runtime.token ~tokens_dir:tokens ~account:None "github.com" in
      Alcotest.(check bool) "absent" false (Runtime.credential ~tokens_dir:tokens ~account:None "github.com");
      private_write path "  ghp_fixture\n";
      Alcotest.(check bool) "present" true (Runtime.credential ~tokens_dir:tokens ~account:None "github.com");
      Alcotest.(check bool) "trimmed token" true (token () = Ok "ghp_fixture");
      Unix.chmod path 0o640;
      Alcotest.(check bool) "group-readable: fail closed" true (token () = Error ());
      Unix.chmod path 0o604;
      Alcotest.(check bool) "world-readable: fail closed" true (token () = Error ());
      Unix.chmod path 0o600;
      List.iter
        (fun (name, data) ->
          private_write path data;
          Alcotest.(check bool) name true (token () = Error ()))
        [
          ("empty", "");
          ("blank", " \n");
          ("two lines", "first\nsecond\n");
          ("inner space", "two words");
          ("control character", "tok\027en");
          ("oversized", String.make 5000 'a');
        ];
      Unix.unlink path;
      Unix.mkdir path 0o700;
      Alcotest.(check bool) "a directory is not a credential" false
        (Runtime.credential ~tokens_dir:tokens ~account:None "github.com");
      Unix.rmdir path;
      Unix.symlink file path;
      Alcotest.(check bool) "a link is not a credential" false
        (Runtime.credential ~tokens_dir:tokens ~account:None "github.com");
      Alcotest.(check bool) "a link is never followed" true (token () = Error ()))

(* FR-018, AC-7 (parser). *)
let auto_approve_setting () =
  let check name raw expected warned =
    let setting, warning = Runtime.auto_approve_setting raw in
    Alcotest.(check bool) name true (setting = expected);
    Alcotest.(check bool) (name ^ ": log line") warned (warning <> None)
  in
  check "unset" None Runtime.Off false;
  check "empty" (Some "") Runtime.Off false;
  check "only separators" (Some " , ,") Runtime.Off false;
  check "every host" (Some " * ") Runtime.Every_host false;
  check "host list" (Some "GitHub.com, ,gitlab.example ")
    (Runtime.Hosts [ "github.com"; "gitlab.example" ]) false;
  check "an IP literal" (Some "github.com,127.0.0.1") Runtime.Off true;
  check "a port" (Some "github.com:443") Runtime.Off true;
  check "star among hosts" (Some "*,github.com") Runtime.Off true;
  check "a trailing dot" (Some "github.com.") Runtime.Off true;
  Alcotest.(check bool) "every host covers" true (Runtime.covers Runtime.Every_host "x.example");
  Alcotest.(check bool) "a listed host covers" true
    (Runtime.covers (Runtime.Hosts [ "gitlab.example" ]) "gitlab.example");
  Alcotest.(check bool) "another host is not covered" false
    (Runtime.covers (Runtime.Hosts [ "gitlab.example" ]) "github.com");
  Alcotest.(check bool) "off covers nothing" false (Runtime.covers Runtime.Off "github.com")

(* AC-1 (route), AC-2, AC-3, AC-4, AC-9 (route), AC-11 (route): register,
   the owner's decision, refusal reported once, approval, revocation. *)
let approval_contract () =
  with_runtime @@ fun h ->
  let clock = Eio.Stdenv.clock h.env and net = Eio.Stdenv.net h.env in
  let store = h.backend.store in
  let send = request ~sw:h.sw ~net ~clock h.address in
  let status code name (actual, _) = Alcotest.(check int) name code actual in
  let expect code error name answer =
    Alcotest.(check (pair int string)) name (code, error) (fst answer, error_code answer)
  in
  let status_fields = [ ("op", `String "status") ] in
  status 401 "requires a session token" (send None status_fields);
  Alcotest.(check bool) "status: available whenever enabled" true
    (h.agent status_fields |> snd |> J.from_string |> U.member "available" = `Bool true);
  List.iter
    (fun url -> expect 400 "invalid_request" ("no canonical form: " ^ url) (h.agent (register_fields url)))
    [ "https://127.0.0.1/team/repo/pull/17"; "https://github.com:8443/team/repo/pull/17";
      "https://github.com./team/repo/pull/17"; "https://u" ^ "@github.com/team/repo/pull/17";
      "http://github.com/team/repo/pull/17"; String.make 1025 'a'; "" ];
  expect 409 "forge_unconfigured" "a host without a credential"
    (h.agent (register_fields "https://gitlab.com/group/project/-/merge_requests/1"));
  status 400 "recipient override refused"
    (h.agent (("recipient", `String "agent") :: register_fields h.request));
  Alcotest.(check int) "nothing stored for refused inputs" 0
    (List.length (ok (Store.requests store)));
  let id = pending_id (h.agent (register_fields h.request)) in
  Alcotest.(check string) "a pending pair keeps its request (another spelling)" id
    (pending_id (h.agent (register_fields "https://GitHub.com/team/repo/pull/17/")));
  Alcotest.(check (list string)) "no forge request before approval" [] !(h.calls);
  (match Forge_watch_route.requests h.backend with
  | Ok (`List [ `Assoc fields ]) ->
      let field name = List.assoc name fields in
      Alcotest.(check string) "id" id (U.to_string (field "id"));
      Alcotest.(check string) "state" "pending" (U.to_string (field "state"));
      Alcotest.(check bool) "incarnation" true
        (field "recipient" = Identity.to_json (identity 1));
      Alcotest.(check string) "canonical request" h.request (U.to_string (field "request"));
      Alcotest.(check string) "host" "github.com" (U.to_string (field "host"));
      Alcotest.(check string) "repository" "team/repo" (U.to_string (field "repository"));
      Alcotest.(check int) "number" 17 (U.to_int (field "number"));
      Alcotest.(check bool) "created" true (match field "created" with `Float _ -> true | _ -> false)
  | _ -> Alcotest.fail "expected one listed request");
  Alcotest.(check bool) "forgeWatch setting" true
    (Forge_watch_route.settings h.backend
    = `Assoc [ ("enabled", `Bool true); ("autoApprove", `Bool false) ]);
  (* the decision route: the owner's browser only, exact bodies *)
  let yes = {|{"decision":"yes"}|} and no = {|{"decision":"no"}|} in
  let post ?origin credential path body =
    owner_post ~sw:h.sw ~env:h.env ~credential ?origin h.address path body
  in
  status 401 "a session token cannot decide"
    (post (`Session (issue h.master ~nonce:old_nonce)) (decision_path id) yes);
  status 401 "no credential" (post `Nothing (decision_path id) yes);
  status 403 "a cross-origin page cannot decide"
    (post ~origin:"https://evil.example" (`Cookie h.master) (decision_path id) yes);
  List.iter
    (fun body -> expect 400 "invalid_fields" ("invalid body " ^ body) (h.owner (decision_path id) body))
    [ {|{"decision":"maybe"}|}; {|{"decision":"yes","always":true}|}; "{}"; {|{"decision":true}|};
      "[]"; "yes" ];
  expect 404 "not_found" "unknown request" (h.owner (decision_path (String.make 32 'f')) yes);
  expect 404 "not_found" "malformed id" (h.owner (decision_path "..") yes);
  Alcotest.(check int) "still pending" 1 (List.length (ok (Store.requests store)));
  status 200 "the owner refuses" (h.owner (decision_path id) no);
  expect 404 "not_found" "decided elsewhere" (h.owner (decision_path id) yes);
  Alcotest.(check int) "no watch after a refusal" 0 (List.length (ok (Store.subscriptions store)));
  expect 403 "refused" "the refusal is reported" (h.agent (register_fields h.request));
  let second = pending_id (h.agent (register_fields h.request)) in
  Alcotest.(check bool) "then the agent may ask again" true (second <> id);
  Alcotest.(check (list string)) "still no forge request" [] !(h.calls);
  status 200 "the owner approves" (h.owner (decision_path second) yes);
  await_watches clock store 1;
  Alcotest.(check bool) "the baseline was read at approval" true (!(h.calls) <> []);
  let sub = List.hd (ok (Store.subscriptions store)) in
  Alcotest.(check string) "register answers the stored watch" (Store.id sub.watch)
    (watch_id (h.agent (register_fields h.request)));
  Alcotest.(check string) "another spelling, same watch" (Store.id sub.watch)
    (watch_id (h.agent (register_fields "https://github.com/team/repo/pull/17/")));
  let grant = (List.hd (ok (Store.grants store))).grant_id in
  Alcotest.(check string) "the request id became the grant id" second grant;
  (* the revoke route *)
  status 401 "a session token cannot revoke"
    (post (`Session (issue h.master ~nonce:old_nonce)) (revoke_path grant) "{}");
  status 403 "a cross-origin page cannot revoke"
    (post ~origin:"https://evil.example" (`Cookie h.master) (revoke_path grant) "{}");
  expect 400 "invalid_fields" "revoke body must be {}" (h.owner (revoke_path grant) {|{"id":1}|});
  expect 404 "not_found" "unknown grant" (h.owner (revoke_path (String.make 32 'e')) "{}");
  status 200 "a same-origin page may decide" (post ~origin:"http://localhost" (`Cookie h.master)
    (revoke_path grant) "{}");
  expect 404 "not_found" "stopped once" (h.owner (revoke_path grant) "{}");
  Alcotest.(check int) "the watch went with the grant" 0
    (List.length (ok (Store.subscriptions store)));
  (* the resume route: the same gate and the same answers *)
  status 401 "a session token cannot resume"
    (post (`Session (issue h.master ~nonce:old_nonce)) (resume_path grant) "{}");
  status 401 "no credential cannot resume" (post `Nothing (resume_path grant) "{}");
  status 403 "a cross-origin page cannot resume"
    (post ~origin:"https://evil.example" (`Cookie h.master) (resume_path grant) "{}");
  expect 400 "invalid_fields" "resume body must be {}" (h.owner (resume_path grant) {|{"id":1}|});
  expect 404 "not_found" "unknown stopped grant" (h.owner (resume_path (String.make 32 'e')) "{}");
  expect 404 "not_found" "malformed grant id" (h.owner (resume_path "..") "{}");
  Alcotest.(check int) "still stopped" 0 (List.length (ok (Store.subscriptions store)));
  h.calls := [];
  status 200 "a same-origin page may resume" (post ~origin:"http://localhost" (`Cookie h.master)
    (resume_path grant) "{}");
  expect 404 "not_found" "resumed once" (h.owner (resume_path grant) "{}");
  await_watches clock store 1;
  Alcotest.(check bool) "a fresh baseline was read" true (!(h.calls) <> []);
  Alcotest.(check string) "the same watch is active again" (Store.id sub.watch)
    (watch_id (h.agent (register_fields h.request)));
  expect 404 "not_found" "an active grant is not resumed" (h.owner (resume_path grant) "{}");
  (* stopped again: the agent's request goes to the owner *)
  status 200 "stopped again" (h.owner (revoke_path grant) "{}");
  let again = pending_id (h.agent (register_fields h.request)) in
  Alcotest.(check bool) "a request after a stop is pending, under its own id" true (again <> grant);
  (match Forge_watch_route.requests h.backend with
  | Ok (`List [ `Assoc fields ]) ->
      Alcotest.(check string) "listed under that id" again (U.to_string (List.assoc "id" fields))
  | _ -> Alcotest.fail "expected the request made again");
  expect 404 "not_found" "a pending request is not resumed" (h.owner (resume_path grant) "{}");
  expect 404 "not_found" "the grant id decides nothing" (h.owner (decision_path grant) yes);
  status 200 "the owner refuses it" (h.owner (decision_path again) no);
  expect 403 "refused" "the refusal is reported once" (h.agent (register_fields h.request));
  let third = pending_id (h.agent (register_fields h.request)) in
  Alcotest.(check bool) "the watch stays stopped: the next request is pending" true
    (third <> again && third <> grant);
  expect 404 "not_found" "a decision for an earlier request applies to no later one"
    (h.owner (decision_path again) yes)

(* AC-2: a failed baseline at approval keeps the grant; the agent's next
   register stores the watch. *)
let baseline_retry () =
  with_runtime @@ fun h ->
  let store = h.backend.store and clock = Eio.Stdenv.clock h.env in
  let id = pending_id (h.agent (register_fields h.request)) in
  h.phase := Dropped_page;
  (* the approval reads a history whose second page fails *)
  Alcotest.(check int) "approved" 200 (fst (h.owner (decision_path id) {|{"decision":"yes"}|}));
  let rec settle n =
    if List.exists (fun url -> String.ends_with ~suffix:"page=2" url) !(h.calls) then ()
    else if n = 0 then Alcotest.fail "the approval never read the failing page"
    else (Eio.Time.sleep clock 0.01; settle (n - 1))
  in
  (* the approval itself reaches the failing page, before any retry of the agent *)
  settle 500;
  Eio.Time.sleep clock 0.05;
  Alcotest.(check int) "no watch after a failed baseline" 0
    (List.length (ok (Store.subscriptions store)));
  Alcotest.(check int) "the grant stays" 1 (List.length (ok (Store.grants store)));
  Alcotest.(check (pair int string)) "the retry reports the forge failure"
    (502, "forge_unavailable") (let a = h.agent (register_fields h.request) in (fst a, error_code a));
  h.phase := Baseline;
  let watch = watch_id (h.agent (register_fields h.request)) in
  Alcotest.(check (list string)) "the next register stored the watch" [ watch ]
    (List.map (fun (s : Store.subscription) -> Store.id s.watch) (ok (Store.subscriptions store)))

(* AC-5, AC-7, AC-8: caps and auto-approve over the route. *)
let caps_and_auto_approve () =
  with_runtime ~auto_approve:(Runtime.Hosts [ "gitlab.example" ]) @@ fun h ->
  let store = h.backend.store in
  let pr n = Printf.sprintf "https://github.com/team/repo/pull/%d" n in
  let first = pending_id (h.agent (register_fields (pr 17))) in
  Alcotest.(check bool) "a host outside the list waits for the owner" true (first <> "");
  for n = 1 to 7 do ignore (pending_id (h.agent (register_fields (pr n)))) done;
  let ninth = h.agent (register_fields (pr 8)) in
  Alcotest.(check (pair int string)) "the ninth pending request" (409, "limit")
    (fst ninth, error_code ninth);
  Alcotest.(check string) "nothing evicted" first (pending_id (h.agent (register_fields (pr 17))));
  Alcotest.(check int) "eight pending" 8 (List.length (ok (Store.requests store)));
  (* the operator turns auto-approve on for every host (read at start) *)
  let auto = { h.backend with auto_approve = (fun _ -> true); auto_approve_on = true } in
  let address = serve_backend ~env:h.env ~sw:h.sw h.config auto in
  let agent =
    request ~sw:h.sw ~net:(Eio.Stdenv.net h.env) ~clock:(Eio.Stdenv.clock h.env) address
      (Some ("MeshSession " ^ issue h.master ~nonce:old_nonce))
  in
  Alcotest.(check bool) "forgeWatch.autoApprove" true
    (Forge_watch_route.settings auto = `Assoc [ ("enabled", `Bool true); ("autoApprove", `Bool true) ]);
  let watch = watch_id (agent (register_fields (pr 17))) in
  Alcotest.(check bool) "a pending pair is granted automatically" true
    (List.exists (fun (g : Store.grant) -> g.grant_id = first && g.automatic) (ok (Store.grants store)));
  Alcotest.(check int) "its request left the listing" 7 (List.length (ok (Store.requests store)));
  (* a refusal not yet reported comes before any automatic grant *)
  let waiting = (List.hd (ok (Store.requests store))).request_id in
  let refused_pr = (List.hd (ok (Store.requests store))).request in
  Alcotest.(check int) "refused" 200 (fst (h.owner (decision_path waiting) {|{"decision":"no"}|}));
  Alcotest.(check (pair int string)) "reported before auto-approve" (403, "refused")
    (let a = agent (register_fields refused_pr) in (fst a, error_code a));
  let granted_auto pr =
    List.exists (fun (g : Store.grant) -> g.request = pr && g.automatic) (ok (Store.grants store))
  in
  ignore (watch_id (agent (register_fields refused_pr)));
  Alcotest.(check bool) "then granted automatically, with a watch" true (granted_auto refused_pr);
  (* a stop beats auto-approve: asking again waits for the owner *)
  let grant = (List.find (fun (g : Store.grant) -> g.grant_id = first) (ok (Store.grants store))).grant_id in
  Alcotest.(check int) "stopped" 200 (fst (h.owner (revoke_path grant) "{}"));
  Alcotest.(check bool) "its watch is stopped" true
    (not (List.exists (fun (s : Store.subscription) -> Store.id s.watch = watch)
            (ok (Store.subscriptions store))));
  let again = pending_id (agent (register_fields (pr 17))) in
  Alcotest.(check bool) "a stopped pair asked again is pending under auto-approve" true
    (again <> grant);
  Alcotest.(check string) "and stays pending" again (pending_id (agent (register_fields (pr 17))));
  Alcotest.(check bool) "not granted" true
    (not (List.exists (fun (g : Store.grant) -> g.grant_id = grant) (ok (Store.grants store))));
  (* an unknown pair under auto-approve: a watch at once *)
  ignore (watch_id (agent (register_fields (pr 99))));
  Alcotest.(check bool) "an unknown pair is granted automatically, with a watch" true
    (granted_auto (pr 99));
  Alcotest.(check int) "without a pending request" 7 (List.length (ok (Store.requests store)));
  (* the owner's approval resumes the stopped watch *)
  Alcotest.(check int) "approved" 200 (fst (h.owner (decision_path again) {|{"decision":"yes"}|}));
  let active () =
    List.exists (fun (s : Store.subscription) -> Store.id s.watch = watch)
      (ok (Store.subscriptions store))
  in
  let rec wait n =
    if not (active ()) && n > 0 then (Eio.Time.sleep (Eio.Stdenv.clock h.env) 0.01; wait (n - 1))
  in
  wait 500;
  Alcotest.(check bool) "the same watch is active again" true (active ())

(* AC-6, FR-015: a dead incarnation's request cannot be decided; the poll
   loop deletes its rows after a successful session list only. *)
let dead_incarnation () =
  with_runtime @@ fun h ->
  let store = h.backend.store and clock = Eio.Stdenv.clock h.env in
  let approved = pending_id (h.agent (register_fields h.request)) in
  Alcotest.(check int) "approved" 200 (fst (h.owner (decision_path approved) {|{"decision":"yes"}|}));
  await_watches clock store 1;
  let waiting = pending_id (h.agent (register_fields "https://github.com/team/repo/pull/18")) in
  let active = pending_id (h.agent (register_fields "https://github.com/team/repo/pull/19")) in
  Alcotest.(check int) "second watch approved" 200
    (fst (h.owner (decision_path active) {|{"decision":"yes"}|}));
  await_watches clock store 2;
  let original = !(h.listing) in
  List.iter
    (fun (name, listing) ->
      h.listing := listing;
      h.poll_once ();
      Alcotest.(check int) (name ^ ": the watches stay") 2 (List.length (ok (Store.subscriptions store)));
      Alcotest.(check int) (name ^ ": the request stays") 1 (List.length (ok (Store.requests store)));
      Alcotest.(check int) (name ^ ": the grants stay") 2 (List.length (ok (Store.grants store))))
    [ ("invalid list", invalid_listing); ("not a list", `Assoc []); ("same incarnation", original) ];
  (* the session is replaced: same name, new creation stamp *)
  h.listing := listed ~created:2 ~nonce:new_nonce;
  Alcotest.(check (pair int string)) "a dead incarnation's request is not decided" (404, "not_found")
    (let a = h.owner (decision_path waiting) {|{"decision":"yes"}|} in (fst a, error_code a));
  Alcotest.(check int) "its watch can still be stopped" 200
    (fst (h.owner (revoke_path approved) "{}"));
  Alcotest.(check (pair int string)) "but not resumed" (404, "not_found")
    (let a = h.owner (resume_path approved) "{}" in (fst a, error_code a));
  Alcotest.(check int) "the other watch is still active before purge" 1
    (List.length (ok (Store.subscriptions store)));
  Alcotest.(check int) "both the active and stopped grants are still stored" 2
    (List.length (ok (Store.displays store ~recipient:(identity 1))));
  h.poll_once ();
  Alcotest.(check int) "its request is deleted" 0 (List.length (ok (Store.requests store)));
  Alcotest.(check int) "its grant is deleted" 0 (List.length (ok (Store.grants store)));
  Alcotest.(check int) "its watch is revoked" 0 (List.length (ok (Store.subscriptions store)));
  Alcotest.(check int) "the stopped grant is deleted too" 0
    (List.length (ok (Store.displays store ~recipient:(identity 1))));
  (* an incarnation created once the list was asked for cannot be in it *)
  match Runtime.present h.backend.identity with
  | Some present ->
      Alcotest.(check bool) "an incarnation newer than the session list is kept" true
        (present (identity (int_of_float (Unix.gettimeofday ()) + 3600)));
      Alcotest.(check bool) "an older one the list does not name is not" false
        (present (identity 3))
  | None -> Alcotest.fail "expected a session list"

(* AC-10: a group-readable credential sends no forge request; the log names
   the watch id only. *)
let unsafe_credential () =
  with_runtime @@ fun h ->
  let store = h.backend.store and clock = Eio.Stdenv.clock h.env in
  let id = pending_id (h.agent (register_fields h.request)) in
  ignore (h.owner (decision_path id) {|{"decision":"yes"}|});
  await_watches clock store 1;
  let watch = Store.id (List.hd (ok (Store.subscriptions store))).watch in
  Unix.chmod (Filename.concat h.tokens "github.com") 0o640;
  h.calls := [];
  h.logs := [];
  h.poll_once ();
  Alcotest.(check (list string)) "no forge request carries the token" [] !(h.calls);
  Alcotest.(check (list string)) "the log names the watch only"
    [ "mesh-web: forge watch " ^ watch ^ ": unable to complete forge read" ] !(h.logs);
  let bad_request url =
    let response = h.agent (register_fields url) in
    (fst response, error_code response) in
  Alcotest.(check (pair int string)) "unsafe implicit credential cannot authorize a new request"
    (409, "forge_unconfigured") (bad_request "https://github.com/team/repo/pull/18");
  let path = Filename.concat h.tokens "github.com" in
  Unix.chmod path 0o600;
  Unix.truncate path 0;
  Alcotest.(check (pair int string)) "empty implicit credential cannot authorize a new request"
    (409, "forge_unconfigured") (bad_request "https://github.com/team/repo/pull/19");
  Alcotest.(check int) "unsafe requests did not create pending grants" 0 (List.length (ok (Store.requests store)));
  Alcotest.(check int) "existing watch is retained" 1 (List.length (ok (Store.subscriptions store)));
  Unix.unlink (Filename.concat h.tokens "github.com");
  h.poll_once ();
  Alcotest.(check (list string)) "a removed credential fails closed too" [] !(h.calls);
  Alcotest.(check (pair int string)) "and a new request is unconfigured" (409, "forge_unconfigured")
    (let a = h.agent (register_fields "https://github.com/team/repo/pull/18") in (fst a, error_code a))

(* AC-9 (route): an empty tokens/ enables the feature, every register is
   unconfigured. *)
let empty_tokens () =
  with_runtime ~credential:false @@ fun h ->
  Alcotest.(check bool) "available" true
    (h.agent [ ("op", `String "status") ] |> snd |> J.from_string |> U.member "available" = `Bool true);
  Alcotest.(check (pair int string)) "no credential yet" (409, "forge_unconfigured")
    (let a = h.agent (register_fields h.request) in (fst a, error_code a));
  Alcotest.(check int) "no request created" 0 (List.length (ok (Store.requests h.backend.store)));
  private_write (Filename.concat h.tokens "github.com") "fixture";
  ignore (pending_id (h.agent (register_fields h.request)))

let gitlab_provider () =
  let request = "https://gitlab.example/group/sub/repo/-/merge_requests/3" in
  let api =
    "https://gitlab.example/api/v4/projects/group%2Fsub%2Frepo/merge_requests/3"
  in
  let page = "?per_page=100&page=1" in
  let calls = ref [] in
  let transport ~meth:_ ~url ~headers:_ ~body:_ =
    calls := url :: !calls;
    if url = api then Ok {|{"state":"opened"}|}
    else if url = api ^ "/discussions" ^ page then
      Ok
        {|[{"notes":[{"id":7,"created_at":"2026-01-01T10:00:00Z","system":false}]}]|}
    else if url = api ^ "/resource_state_events" ^ page then Ok "[]"
    else if url = api ^ "/approvals" || url = api ^ "/pipelines" ^ page then Error "not available"
    else Alcotest.failf "unexpected local fixture request %s" url
  in
  let execute = Forge_watch_runtime.scoped_execute ~request transport in
  let target =
    match Forge_watch_provider.canonical request with
    | Some r -> r.target
    | None -> Alcotest.fail "expected a GitLab request"
  in
  let notice =
    match Forge_watch_provider.poll target ~token:"fixture" execute with
    | Ok (_, _, [ event ], _) -> event
    | _ -> Alcotest.fail "expected one notice from GitLab"
  in
  Alcotest.(check string)
    "typed GitLab reader decoded the note" "mr-note:7" notice.Store.key;
  Alcotest.(check (list string))
    "typed reader sent only intended encoded requests"
    [ api; api ^ "/discussions" ^ page; api ^ "/resource_state_events" ^ page;
      api ^ "/approvals"; api ^ "/pipelines" ^ page ]
    (List.rev !calls)

let owner_info ?(created = 1) ~sw ~env ~master address =
  http ~sw ~net:(Eio.Stdenv.net env) ~clock:(Eio.Stdenv.clock env) address
    (Printf.sprintf
       "GET /api/session-info?session=agent&created=%d HTTP/1.1\r\n\
        Host: localhost\r\nCookie: mesh_auth=%s\r\nConnection: close\r\n\r\n" created (cookie master))

(* A Session Info row of a forge watch: label, link, title, grant id,
   whether it was granted automatically and whether it is not watching yet. *)
let info_row ?tooltip ?(automatic = false) ?(not_yet = false) ?(limit = false)
    ?(restart_pending = false) ?revoke ?resume
    label url =
  `Assoc
    ([ ("label", `String label); ("url", `String url) ]
    @ Option.to_list (Option.map (fun s -> ("tooltip", `String s)) tooltip)
    @ Option.to_list (Option.map (fun id -> ("revoke", `String id)) revoke)
    @ Option.to_list (Option.map (fun id -> ("resume", `String id)) resume)
    @ (if automatic then [ ("automatic", `Bool true) ] else [])
    @ (if not_yet then [ ("notWatchingYet", `Bool true) ] else [])
    @ (if limit then [ ("limitReached", `Bool true) ] else [])
    @ if restart_pending then [ ("restartPending", `Bool true) ] else [])

(* A self-contained installation with no subscribed agent hooks. *)
let install_hooks dir =
  let source agent =
    `Assoc [ ("agent", `String (Launch_agent.Agent.to_string agent));
             ("events", `List []); ("subscriptions", `Assoc []);
             ("timeout", `Assoc [("value", `Int 5)]); ("inject", `Assoc []) ]
  in
  let consumer = `Assoc [("name", `String "project_context");
                         ("program", `String "work-read");
                         ("switch", `String "MESH_PROJECT_HOOKS")] in
  private_write (Filename.concat dir "agent-hooks.json")
    (J.to_string (`Assoc [("consumers", `List [consumer]);
                          ("sources", `List (List.map source Launch_agent.Agent.all))]))

let spawn_web binary ~env ~sw ~dir ~extra =
  let static = Filename.concat dir "static" in
  private_directory static;
  let net = Eio.Stdenv.net env in
  let address = Eio.Switch.run (fun sw ->
    Eio.Net.listening_addr (Eio.Net.listen ~sw ~backlog:1 net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, 0)))) in
  let port = match address with `Tcp (_, p) -> p | `Unix _ -> assert false in
  let manager = Eio.Stdenv.process_mgr env in
  let output, child_output = Eio.Process.pipe ~sw manager in
  let child = Eio.Process.spawn ~sw manager ~stdout:child_output ~stderr:child_output
    ~env:(Array.append
            [| "HOME=" ^ dir; "PATH=/usr/bin:/bin"; "MESH_HOST=127.0.0.1";
               Printf.sprintf "MESH_PORT=%d" port; "MESH_CONF_DIR=" ^ dir;
               "MESH_RUNTIME_DIR=" ^ dir |] extra)
    [binary; static] in
  Eio.Flow.close child_output;
  (address, child, Eio.Buf_read.of_flow ~max_size:65536 output)

(* Read the server's log until [last]; the lines read before it. *)
let read_log ~clock logs last =
  Eio.Time.with_timeout_exn clock 10. (fun () ->
    let rec wait seen =
      let line = Eio.Buf_read.line logs in
      if line = last then List.rev seen else (prerr_endline line; wait (line :: seen))
    in
    wait [])

let ignored_line =
  "mesh-web: MESH_FORGE_WATCH_CONFIG is ignored: forge watch requests are \
   approved in the page and credentials are read from forge-watch/tokens/<host>"

(* AC-9: without tokens/ the feature initializes an empty private store; the former variable is only
   reported as ignored, its file never read. *)
let production_disabled binary () =
  with_front @@ fun ~dir ~raw_master:_ ~master:_ ~config:_ ~env ~sw ~listing:_
    ~backend_identity:_ ->
  let clock = Eio.Stdenv.clock env in
  install_hooks dir;
  (* a FIFO: opening it to read would block the server's start *)
  let former = Filename.concat dir "former-grants.json" in
  Unix.mkfifo former 0o600;
  let _, child, logs =
    spawn_web binary ~env ~sw ~dir ~extra:[| "MESH_FORGE_WATCH_CONFIG=" ^ former |]
  in
  Fun.protect ~finally:(fun () ->
    Eio.Process.signal child Sys.sigterm;
    ignore (Eio.Process.await child)) (fun () ->
    let before = read_log ~clock logs "mesh-web: forge watch enabled" in
    Alcotest.(check bool) "the former variable is reported as ignored" true
      (List.mem ignored_line before);
    Alcotest.(check bool) "fresh installation has a watch store" true
      (Sys.file_exists (Filename.concat dir "forge-watch/watch.sqlite3"));
    Alcotest.(check int) "fresh token directory is private" 0o700
      (Unix.stat (Runtime.tokens_dir dir)).st_perm)

let production_session_info binary () =
  with_front @@ fun ~dir ~raw_master:_ ~master ~config:_ ~env ~sw ~listing
    ~backend_identity:_ ->
  install_hooks dir;
  let owner = identity ~agent:"opencode" 1 in
  let set_notice notice =
    let meta = [("known_agent", `String "opencode"); ("nonce", `String old_nonce)]
               @ Option.to_list (Option.map (fun value -> ("notice", `String value)) notice) in
    match listed ~created:1 ~nonce:old_nonce with
    | `List [`Assoc fields] ->
        listing := `List [`Assoc (("meta", `Assoc meta) :: List.remove_assoc "meta" fields)]
    | _ -> assert false
  in
  set_notice None;
  let binding = "https://git.example/group/sub/repo/-/merge_requests/3" in
  let second = "https://github.example/team/project/pull/42" in
  let pending = "https://github.example/team/project/pull/43" in
  (* Enabled without any credential: every background poll stops before
     transport. The former configuration file names a grant that must not
     count. *)
  ignore (tokens_of dir);
  let former = Filename.concat dir "grants.json" in
  private_write former
    (J.to_string (`List [ `Assoc [
       ("request", `String pending); ("recipient", Identity.to_json owner);
       ("allow_notices", `Bool true);
       ("token_file", `String (Filename.concat dir "absent-token")) ] ]));
  let store_path = Filename.concat dir "forge-watch/watch.sqlite3" in
  let with_store f =
    let store = ok (Store.open_store store_path) in
    Fun.protect ~finally:(fun () -> Store.close store) (fun () -> f store)
  in
  let automatic =
    with_store (fun store ->
        match ok (Store.request store ~recipient:owner ~binding ~auto:true ~now:1.) with
        | Store.Allowed grant -> grant.grant_id
        | _ -> Alcotest.fail "expected an automatic grant")
  in
  let watch = with_store (fun store ->
      Store.id (ok (Store.register store ~recipient:owner ~binding ~baseline:[]))) in
  let manual, waiting =
    with_store (fun store ->
        let ask request =
          match ok (Store.request store ~recipient:owner ~binding:request ~auto:false ~now:2.) with
          | Store.Awaiting_owner grant -> grant.grant_id
          | _ -> Alcotest.fail "expected a pending request"
        in
        let manual = ask second in
        ignore (ok (Store.decide store ~id:manual ~allow:true ~now:3.));
        (manual, ask pending))
  in
  let clock = Eio.Stdenv.clock env in
  let address, child, logs =
    spawn_web binary ~env ~sw ~dir ~extra:[| "MESH_FORGE_WATCH_CONFIG=" ^ former |]
  in
  Fun.protect ~finally:(fun () ->
    Eio.Process.signal child Sys.sigterm;
    ignore (Eio.Process.await child)) (fun () ->
    (* A publisher returns no data while the store is busy. Wait until the
       actual startup poll reports its outcome before asserting the idle view. *)
    let before =
      read_log ~clock logs ("mesh-web: forge watch " ^ watch ^ ": unable to complete forge read")
    in
    Alcotest.(check bool) "the former variable is reported as ignored" true
      (List.mem ignored_line before);
    Alcotest.(check bool) "the start says forge watch is enabled" true
      (List.mem "mesh-web: forge watch enabled" before);
    let rows () =
      let status, body = owner_info ~sw ~env ~master address in
      Alcotest.(check int) "owner route status" 200 status;
      J.from_string body
    in
    (* displays_current can withhold the entire list while a background
       poll owns the store. Only retry that empty publication when rows
       are expected. Check nonempty responses and permission loss at once. *)
    let rec visible_rows remaining =
      match rows () with
      | `Assoc [("rows", `List [])] when remaining > 0 ->
          Eio.Time.sleep clock 0.02;
          visible_rows (remaining - 1)
      | result -> result
    in
    let row = info_row ~automatic:true ~revoke:automatic "group/sub/repo #3" binding in
    let extra = info_row ~revoke:manual "team/project #42" second in
    let not_yet = info_row ~not_yet:true ~revoke:manual "team/project #42" second in
    Alcotest.(check bool)
      "an automatic grant shows its revoke control and mark; a grant without a baseline yet \
       can be stopped too, marked not watching yet"
      true (visible_rows 100 = `Assoc [("rows", `List [row; not_yet])]);
    List.iter (fun notice ->
      set_notice (Some notice);
      Alcotest.(check bool) "same name/stamp/agent loses the forge read permission"
        true (rows () = `Assoc [("rows", `List [])]))
      ["opencode-unreadable"; "opencode-unsupported"];
    set_notice None;
    Alcotest.(check bool) "the same watch returns when the agent is ready"
      true (visible_rows 100 = `Assoc [("rows", `List [row; not_yet])]);
    with_store (fun store -> ignore (ok (Store.register store ~recipient:owner ~binding:second ~baseline:[])));
    Alcotest.(check bool) "two granted watches on different forges appear together" true
      (visible_rows 100 = `Assoc [("rows", `List [row; extra])]);
    let post ?origin path body =
      owner_post ~sw ~env ~credential:(`Cookie master) ?origin address path body
    in
    Alcotest.(check int) "a cross-origin revoke is refused" 403
      (fst (post ~origin:"https://evil.example" (revoke_path manual) "{}"));
    Alcotest.(check int) "the owner stops from the page" 200 (fst (post (revoke_path manual) "{}"));
    let stopped_extra = info_row ~resume:manual "team/project #42" second in
    Alcotest.(check bool) "the stopped watch stays, to be resumed; the other is untouched" true
      (visible_rows 100 = `Assoc [("rows", `List [row; stopped_extra])]);
    Alcotest.(check int) "the owner approves a request" 200
      (fst (post (decision_path waiting) {|{"decision":"yes"}|}));
    Alcotest.(check int) "decided once" 404
      (fst (post (decision_path waiting) {|{"decision":"no"}|}));
    Alcotest.(check int) "the automatic grant is stopped too" 200
      (fst (post (revoke_path automatic) "{}"));
    let stopped_row = info_row ~resume:automatic "group/sub/repo #3" binding in
    (* without a credential the approved request's baseline read fails: listed all the
       same, with its stop control, not watching yet *)
    let approved_row = info_row ~not_yet:true ~revoke:waiting "team/project #43" pending in
    Alcotest.(check bool) "a stopped row loses its automatic mark" true
      (visible_rows 100 = `Assoc [("rows", `List [stopped_row; stopped_extra; approved_row])]);
    Alcotest.(check int) "a cross-origin resume is refused" 403
      (fst (post ~origin:"https://evil.example" (resume_path manual) "{}"));
    Alcotest.(check int) "the owner resumes from the page" 200 (fst (post (resume_path manual) "{}"));
    (* without a credential the background baseline fails: store it here *)
    with_store (fun store -> ignore (ok (Store.register store ~recipient:owner ~binding:second ~baseline:[])));
    Alcotest.(check bool) "the resumed watch is active again" true
      (visible_rows 100 = `Assoc [("rows", `List [stopped_row; extra; approved_row])]);
    with_store (fun store ->
        Alcotest.(check (list string)) "the former file granted nothing"
          (List.sort compare [ waiting; manual ])
          (List.sort compare (List.map (fun (g : Store.grant) -> g.grant_id) (ok (Store.grants store))))))

let watch_raw rpc action fields =
  rpc "tools/call"
    [
      ("name", `String "watch");
      ( "arguments",
        `Assoc [ ("action", `String action); ("arguments", `Assoc fields) ] );
    ]

let text_of result =
  U.member "content" result |> U.to_list
  |> List.map (fun item -> U.member "text" item |> U.to_string)
  |> String.concat "\n"

let contains ~sub text =
  let n = String.length sub and m = String.length text in
  let rec go i = i + n <= m && (String.sub text i n = sub || go (i + 1)) in
  go 0

let restored_watch binary forge () =
  with_front @@ fun ~dir ~raw_master:_ ~master ~config ~env ~sw ~listing ~backend_identity ->
  let phase = ref Baseline and time = ref 0. in
  let binding, _, _, calls, execute = downstream_fixture forge ~phase ~withdraw:ignore in
  let tokens = tokens_of dir in
  private_write (Filename.concat tokens (Option.get (Uri.host (Uri.of_string binding)))) "fixture";
  let old_ = identity 1 and new_ = identity 3 in
  let recovery_ready = ref false in
  let snapshot = Filename.concat dir "sessions-snapshot.json" in
  let now = Unix.gettimeofday () in
  let lost_entry = `Assoc [ ("name", `String "agent"); ("created", `Int 1); ("cwd", `String "/");
    ("agent", `Assoc [("type", `String "codex"); ("session_id", `Null); ("argv", `List [])]);
    ("lost_at", `Float (now -. 2. *. 86400.)) ] in
  let snapshot_lost lost = private_write snapshot (J.to_string (`Assoc [("live", `List []); ("lost", `List lost)])) in
  let offers () =
    if not !recovery_ready then None
    else
      let raw = In_channel.with_open_bin snapshot In_channel.input_all in
      Option.map (List.filter_map Identity.of_json) (Respawn_snapshot.watch_offers (`Text raw) ~now)
  in
  let clock = Eio.Stdenv.clock env in
  let with_server ?auto_approve f =
    Eio.Switch.run @@ fun run_sw ->
    let backend, poll = Runtime.prepare ~now:(fun () -> !time) ~sw:run_sw ~clock
        ~conf_dir:dir ~identity:backend_identity ~wake:None ~execute ~offers ?auto_approve () |> ok_string in
    let address = serve_backend ~env ~sw:run_sw config backend in
    f backend poll address
  in
  let client address nonce = with_mcp binary ~env address (issue master ~nonce) in
  let messages rpc = watch_call rpc "inbox" [] |> U.member "messages" |> U.to_list in
  let ids rpc = List.map (fun m -> U.member "delivery_id" m |> U.to_string) (messages rpc) in
  let only_watch store = match ok (Store.subscriptions store) with
    | [sub] -> Store.id sub.watch
    | _ -> Alcotest.fail "expected one active watch" in
  let watch, grant, unread = with_server ~auto_approve:Runtime.Every_host (fun backend poll address ->
    client address old_nonce (fun rpc ->
      let watch = watch_call rpc "register" [("request", `String binding)] |> U.member "watch_id" |> U.to_string in
      let grant = (List.hd (ok (Store.grants backend.store))).grant_id in
      phase := New_events;
      time := 60.;
      poll ();
      let unread = ids rpc in
      Alcotest.(check int) "two unread notices before restart" 2 (List.length unread);
      (watch, grant, unread))) in
  listing := `List [];
  snapshot_lost [lost_entry];
  with_server (fun backend poll address ->
    let before = !calls in
    poll ();
    Alcotest.(check string) "startup before the first durable listing retains the watch" watch (only_watch backend.store);
    recovery_ready := true;
    poll ();
    Alcotest.(check string) "a two-day-old restore offer retains the watch" watch (only_watch backend.store);
    listing := listed ~created:2 ~nonce:new_nonce;
    poll ();
    client address new_nonce (fun rpc -> Alcotest.(check int) "unrelated homonym has no notices" 0 (List.length (messages rpc)));
    let status, body = owner_info ~created:2 ~sw ~env ~master address in
    Alcotest.(check int) "owner info for unrelated agent" 200 status;
    Alcotest.(check bool) "unrelated homonym has no authorized watch" true (J.from_string body = `Assoc [("rows", `List [])]);
    Alcotest.(check (list string)) "no forge reads while the recipient is absent" before !calls);
  (* The restore callback also transfers while the connector is disabled. *)
  listing := listed ~created:3 ~nonce:old_nonce;
  ignore (ok (Runtime.transfer_existing ~conf_dir:dir ~old_ ~new_));
  snapshot_lost [];
  with_server (fun backend poll address ->
    client address old_nonce (fun rpc ->
      let status, body = owner_info ~created:3 ~sw ~env ~master address in
      Alcotest.(check int) "restored owner info" 200 status;
      let label = match forge with Github -> "team/repo #17" | Gitlab -> "group/sub/repo #3" in
      Alcotest.(check bool) "restored watch is listed and still approved" true
        (J.from_string body = `Assoc [("rows", `List [info_row ~tooltip:"Reviewed <change>" ~automatic:true ~revoke:grant label binding])]);
      Alcotest.(check string) "restored watch ID is unchanged" watch (only_watch backend.store);
      Alcotest.(check (list string)) "old unread notices retain delivery IDs" unread (ids rpc);
      phase := Withdrawn;
      time := 3660.;
      poll ();
      let after = ids rpc in
      Alcotest.(check int) "one new notice after restore without register" 3 (List.length after);
      Alcotest.(check bool) "previous receipts are retained" true (List.for_all (fun id -> List.mem id after) unread);
      poll ();
      Alcotest.(check (list string)) "poll replay does not duplicate receipts" after (ids rpc);
      List.iter (fun id -> ignore (watch_call rpc "ack" [("delivery_id", `String id)])) after));
  with_server (fun backend poll address ->
    time := 7260.;
    poll ();
    client address old_nonce (fun rpc ->
      Alcotest.(check string) "watch survives a second restart" watch (only_watch backend.store);
      Alcotest.(check int) "acknowledged notices do not return" 0 (List.length (messages rpc))));
  listing := `List [];
  let bound = match lost_entry with
    | `Assoc fields -> `Assoc (("restoring", `Assoc [("nonce", `String old_nonce); ("created", `Int 3);
        ("target_name", `String "agent"); ("ordinary_resumed", `Bool true)]) :: fields)
    | _ -> assert false in
  snapshot_lost [bound];
  with_server (fun backend poll _ ->
    let before = !calls in
    poll ();
    Alcotest.(check string) "a bound missing target retains the watch" watch (only_watch backend.store);
    Alcotest.(check (list string)) "a missing target does not trigger a forge read" before !calls;
    snapshot_lost [];
    poll ();
    Alcotest.(check int) "without a remaining restore offer the watch is purged" 0 (List.length (ok (Store.subscriptions backend.store))))

let standalone_watches binary forge () =
  with_front @@ fun ~dir ~raw_master:_ ~master ~config ~env ~sw ~listing:_ ~backend_identity ->
  let host, issue_url, ci, api, comment_path, event_path, issue_state, ci_initial, ci_changed, result_message, anchor =
    match forge with
    | Github ->
        ("github.com", "https://github.com/team/repo/issues/7", "https://github.com/team/repo/actions/runs/8",
         "https://api.github.com/repos/team/repo", "/comments", "/events", "open",
         {|{"id":8,"run_attempt":1,"status":"queued","conclusion":null}|},
         {|{"id":8,"run_attempt":1,"status":"completed","conclusion":"success"}|},
         "Workflow run attempt 1 success", "#issuecomment-1")
    | Gitlab ->
        ("gitlab.com", "https://gitlab.com/team/repo/-/issues/7", "https://gitlab.com/team/repo/-/pipelines/8",
         "https://gitlab.com/api/v4/projects/team%2Frepo", "/notes", "/resource_state_events", "opened",
         {|{"id":8,"status":"pending"}|}, {|{"id":8,"status":"success"}|}, "Pipeline success", "#note_1")
  in
  private_write (Filename.concat (tokens_of dir) host) "fixture";
  let changed = ref false and now = ref 0. and calls = ref 0 in
  let page = "?per_page=100&page=1" in
  let issue_api = api ^ "/issues/7" in
  let ci_api = api ^ (match forge with Github -> "/actions/runs/8" | Gitlab -> "/pipelines/8") in
  let execute ~meth ~url ~headers:_ ~body:_ =
    incr calls;
    Alcotest.(check string) "GET only" "GET" meth;
    if url = issue_api then
      let key = match forge with Github -> "number" | Gitlab -> "iid" in
      Ok (Printf.sprintf {|{%S:7,"state":%S,"title":"Issue"}|} key issue_state)
    else if url = issue_api ^ comment_path ^ page then
      Ok (if !changed then {|[{"id":1,"system":false,"created_at":"2026-01-01T10:00:00Z"}]|} else "[]")
    else if url = issue_api ^ event_path ^ page then Ok "[]"
    else if url = ci_api then Ok (if !changed then ci_changed else ci_initial)
    else Alcotest.failf "unexpected request %s" url
  in
  let clock = Eio.Stdenv.clock env in
  let backend, poll = Runtime.prepare ~now:(fun () -> !now) ~sw ~clock ~conf_dir:dir
    ~identity:backend_identity ~wake:None ~execute () |> ok_string in
  let address = serve_backend ~env ~sw config backend in
  with_mcp binary ~env address (issue master ~nonce:old_nonce) (fun rpc ->
    let register url =
      let answer = watch_call rpc "register" [ "request", `String url ] in
      U.member "pending" answer |> U.member "id" |> U.to_string
    in
    let issue_id = register issue_url and ci_id = register ci in
    Alcotest.(check int) "no reads before approval" 0 !calls;
    List.iter (fun id ->
      let status, _ = owner_post ~sw ~env ~credential:(`Cookie master) address (decision_path id) {|{"decision":"yes"}|} in
      Alcotest.(check int) "approved" 200 status) [ issue_id; ci_id ];
    await_watches clock backend.store 2;
    let messages () = watch_call rpc "inbox" [] |> U.member "messages" |> U.to_list
      |> List.map (fun data -> U.member "text" data |> U.to_string) |> List.sort String.compare in
    Alcotest.(check (list string)) "quiet baselines" [] (messages ());
    changed := true;
    now := 60.; poll ();
    let expected = List.sort String.compare [ "New comment: " ^ issue_url ^ anchor; result_message ^ ": " ^ ci ] in
    Alcotest.(check (list string)) "new events reach requesting agent" expected (messages ());
    now := 120.; poll ();
    Alcotest.(check (list string)) "repeated poll does not duplicate" expected (messages ());
    let unregister url =
      watch_call rpc "unregister" [ "request", `String url ]
      |> U.member "unregistered" |> U.to_int in
    Alcotest.(check int) "unregister standalone issue" 1 (unregister issue_url);
    Alcotest.(check (list string)) "only CI notices remain" [ result_message ^ ": " ^ ci ] (messages ());
    Alcotest.(check int) "unregister standalone CI" 1 (unregister ci);
    Alcotest.(check (list string)) "no notices remain" [] (messages ());
    Alcotest.(check bool) "no standalone watch data remains" false
      (ok (Store.has_recipient backend.store (identity 1))))

(* AC-1, AC-13 (server), AC-15: the real MCP server over the agent route,
   approval through the owner route, no MESH_FORGE_WATCH_CONFIG anywhere. *)
let mcp_forge_watch binary forge () =
  with_front
  @@
  fun ~dir
    ~raw_master:_
    ~master
    ~config
    ~env
    ~sw
    ~listing
    ~backend_identity
  ->
  let tokens = tokens_of dir in
  let phase = ref Baseline in
  let withdraw = ref (fun () -> ()) in
  let request, comment_link, final_page, calls, execute =
    downstream_fixture forge ~phase ~withdraw:(fun () -> !withdraw ())
  in
  let host = Option.get (Uri.host (Uri.of_string request)) in
  let token_file = Filename.concat tokens host in
  private_write token_file "fixture";
  let local_reads = ref 0 and after_read = ref (fun () -> ()) in
  let measured_identity =
    { backend_identity with G4_routes.blocking =
        (fun f ->
          incr local_reads;
          let result = backend_identity.blocking f in
          let after = !after_read in
          after_read := (fun () -> ());
          after ();
          result) }
  in
  let clock = Eio.Stdenv.clock env in
  let time = ref 0. in
  let with_server ?auto_approve f =
    Eio.Switch.run @@ fun sw ->
    let backend, poll_once =
      Forge_watch_runtime.prepare ~now:(fun () -> !time) ~sw ~clock
        ~conf_dir:dir ~identity:measured_identity ~wake:None ~execute ?auto_approve ()
      |> ok_string
    in
    let address = serve_backend ~env ~sw config backend in
    f backend poll_once address
  in
  let client address f =
    with_mcp binary ~env address (issue master ~nonce:old_nonce) f
  in
  let owner address path body =
    owner_post ~sw ~env ~credential:(`Cookie master) address path body
  in
  let register rpc =
    watch_call rpc "register" [ ("request", `String request) ]
    |> U.member "watch_id" |> U.to_string
  in
  let inbox rpc =
    watch_call rpc "inbox" [] |> U.member "messages" |> U.to_list
  in
  let read_messages rpc =
    List.map (fun m -> U.member "text" m |> U.to_string) (inbox rpc)
  in
  let check_messages name expected rpc =
    Alcotest.(check (list string)) name expected (read_messages rpc)
  in
  let later =
    [ "New comment: " ^ comment_link; "Request merged: " ^ request ]
  in
  let label = match forge with Github -> "team/repo #17" | Gitlab -> "group/sub/repo #3" in
  let grant = ref "" in
  let check_info ?(stopped = false) ?(restart_pending = false) message address titles =
    let before = !calls in
    let status, body = owner_info ~sw ~env ~master address in
    Alcotest.(check int) "owner route status" 200 status;
    let expected =
      List.map
        (fun tooltip ->
          if restart_pending then info_row ?tooltip ~restart_pending label request
          else if stopped then info_row ?tooltip ~resume:!grant label request
          else info_row ?tooltip ~revoke:!grant label request)
        titles
    in
    Alcotest.(check bool) message true
      (J.from_string body = `Assoc [("rows", `List expected)]);
    Alcotest.(check (list string)) "owner route never contacts forge" before !calls
  in
  let watch =
    with_server (fun backend poll address ->
        check_info "no watch before a request" address [];
        client address (fun rpc ->
            Alcotest.(check bool)
              "the public binary discovers watch" true (discover_watch rpc);
            let tools = rpc "tools/list" [] |> U.member "tools" |> U.to_list in
            let description =
              List.find (fun tool -> U.member "name" tool = `String "watch") tools
              |> U.member "description" |> U.to_string
            in
            Alcotest.(check bool) "the group describes the approval" true
              (contains ~sub:"approv" description);
            Alcotest.(check bool) "no configured request any more" false
              (contains ~sub:"configured" description);
            let pending = watch_raw rpc "register" [ ("request", `String request) ] in
            Alcotest.(check bool) "pending is not an error" true
              (U.member "isError" pending <> `Bool true);
            let id =
              U.member "structuredContent" pending |> U.member "pending" |> U.member "id" |> U.to_string
            in
            Alcotest.(check bool) "the pending answer is structured" true (String.length id = 32);
            let text = text_of pending in
            Alcotest.(check bool) "it says approval is pending in Mesh" true
              (contains ~sub:"pending in Mesh" text);
            Alcotest.(check bool) "it says to call watch.register again later" true
              (contains ~sub:"watch.register again" text);
            Alcotest.(check bool) "it says not to ask in chat" true
              (contains ~sub:"Do not ask" text);
            Alcotest.(check (list string)) "no forge request while pending" [] !calls;
            check_info "a pending request is not an active watch" address [];
            let unconfigured =
              watch_raw rpc "register"
                [ ("request", `String "https://unconfigured.example/team/repo/pull/1") ]
            in
            Alcotest.(check bool) "an unconfigured host is an error" true
              (U.member "isError" unconfigured = `Bool true);
            Alcotest.(check string) "a structured one" "forge_unconfigured"
              (U.member "structuredContent" unconfigured |> U.member "error" |> U.to_string);
            Alcotest.(check int) "the owner approves" 200
              (fst (owner address (decision_path id) {|{"decision":"yes"}|}));
            await_watches clock backend.Forge_watch_route.store 1;
            grant := id;
            let watch = register rpc in
            check_info "authorized baseline" address [Some "Initial title"];
            let original = !listing in
            after_read := (fun () ->
              match original with
              | `List [`Assoc fields] ->
                  let meta = U.member "meta" (`Assoc fields) |> U.to_assoc in
                  listing := `List [`Assoc (("meta", `Assoc (("notice", `String "opencode-unreadable") :: meta))
                                             :: List.remove_assoc "meta" fields)]
              | _ -> assert false);
            check_info "mail permission lost before publication" address [];
            let before = !local_reads in
            check_info "ineligible agent cannot recover a stale projection" address [];
            Alcotest.(check int) "ineligible preparation did not read stored titles" before !local_reads;
            listing := original;
            listing := listed ~created:2 ~nonce:new_nonce;
            let status, _ = owner_info ~sw ~env ~master address in
            Alcotest.(check int) "old grant cannot match another incarnation" 409 status;
            listing := original;
            check_messages "existing comments form a quiet baseline" [] rpc;
            phase := Dropped_page;
            let previous_calls = List.length !calls in
            Alcotest.(check string)
              "same registration succeeds during an outage" watch (register rpc);
            Alcotest.(check int)
              "retry did not touch the forge" previous_calls
              (List.length !calls);
            time := !time +. 60.;
            poll ();
            check_info "incomplete poll retained previous title" address [Some "Initial title"];
            check_messages "failed second page delivers nothing" [] rpc;
            phase := New_events;
            time := !time +. 60.;
            poll ();
            let after_change = List.length !calls in
            poll ();
            Alcotest.(check int) "no early read" after_change (List.length !calls);
            check_info "updated title" address [Some "Reviewed <change>"];
            check_messages "both later events exactly once" later rpc;
            watch))
  in
  with_server (fun backend poll address ->
      client address (fun rpc ->
          check_info "title persists across restart" address [Some "Reviewed <change>"];
          check_messages "after restart, unread receipts return once" later rpc;
          time := !time +. 3540.;
          let before_restart_poll = List.length !calls in
          poll ();
          Alcotest.(check int) "restart respects hourly deadline up to the last minute" before_restart_poll (List.length !calls);
          check_messages "poll after restart does not duplicate receipts" later
            rpc;
          Alcotest.(check string)
            "same watch survives a restart and does not reset" watch
            (register rpc);
          List.iter
            (fun m ->
              let id = U.member "delivery_id" m in
              ignore (watch_call rpc "ack" [ ("delivery_id", id) ]))
            (inbox rpc);
          check_messages "public ack hides both notices" [] rpc;
          (* AC-10: a group-readable credential sends nothing *)
          Unix.chmod token_file 0o640;
          let before = !calls in
          time := !time +. 60.;
          poll ();
          Alcotest.(check (list string)) "a group-readable credential is not used" before !calls;
          Unix.chmod token_file 0o600;
          (* the owner revokes while a poll reads the last page *)
          withdraw := (fun () ->
            Alcotest.(check int) "revoked from the page" 200
              (fst (owner address (revoke_path !grant) "{}")));
          phase := Withdrawn;
          calls := [];
          poll ();
          (match !calls with
          | last :: _ ->
              Alcotest.(check string)
                "revocation stopped further API requests" final_page last
          | [] -> Alcotest.fail "poll did not reach revocation fixture");
          Alcotest.(check int) "the watch is revoked" 0
            (List.length (ok (Store.subscriptions backend.Forge_watch_route.store)));
          let title = [ Some "Reviewed <change>" ] in
          check_info ~stopped:true "a stopped watch stays in Session Info, to be resumed"
            address title;
          check_messages "stopped notices are not returned" [] rpc;
          calls := [];
          poll ();
          Alcotest.(check (list string)) "no poll after a stop" [] !calls;
          (* the owner resumes: a fresh baseline, without the pause's comment *)
          withdraw := (fun () -> ());
          Alcotest.(check int) "resumed from the page" 200
            (fst (owner address (resume_path !grant) "{}"));
          await_watches clock backend.Forge_watch_route.store 1;
          Alcotest.(check bool) "a fresh baseline was read" true (!calls <> []);
          check_info "the resumed watch is active again" address title;
          Alcotest.(check string) "the same watch" watch (register rpc);
          let calls_before_poll = List.length !calls in
          time := !time +. 3600.;
          poll ();
          Alcotest.(check bool) "the resumed watch was polled" true
            (List.length !calls > calls_before_poll);
          check_messages "the comment made during the pause is not replayed" [] rpc;
          Alcotest.(check int) "stopped again" 200
            (fst (owner address (revoke_path !grant) "{}"));
          check_info ~stopped:true "stopped again" address title));
  with_server ~auto_approve:Runtime.Every_host (fun backend _ address ->
      client address (fun rpc ->
          let title = [ Some "Reviewed <change>" ] in
          check_info ~stopped:true "a stop survives a restart" address title;
          Alcotest.(check bool) "a new MCP still discovers watch" true (discover_watch rpc);
          let pending = watch_raw rpc "register" [ ("request", `String request) ] in
          Alcotest.(check bool) "asking again after a stop is not an error" true
            (U.member "isError" pending <> `Bool true);
          let again =
            U.member "structuredContent" pending |> U.member "pending" |> U.member "id"
            |> U.to_string
          in
          Alcotest.(check bool) "it is pending for the owner, even with auto-approve" true
            (again <> !grant);
          Alcotest.(check int) "no watch while pending" 0
            (List.length (ok (Store.subscriptions backend.Forge_watch_route.store)));
          check_info "a pending request is not a Session Info row" address [];
          Alcotest.(check int) "the owner refuses the first restart" 200
            (fst (owner address (decision_path again) {|{"decision":"no"}|}));
          let answer = watch_raw rpc "register" [ ("request", `String request) ] in
          Alcotest.(check bool) "the refusal is reported once" true
            (U.member "structuredContent" answer |> U.member "error" = `String "refused");
          check_info ~stopped:true "the refused watch stays stopped" address title;
          let pending = watch_raw rpc "register" [ ("request", `String request) ] in
          let next = U.member "structuredContent" pending |> U.member "pending" |> U.member "id" |> U.to_string in
          Alcotest.(check bool) "the new request has its own approval ID" true (next <> again);
          check_info ~restart_pending:true "the stopped row remains during the new request" address title;
          Alcotest.(check int) "resume cannot approve the pending request" 404
            (fst (owner address (resume_path !grant) "{}"));
          Alcotest.(check int) "the owner approves" 200
            (fst (owner address (decision_path next) {|{"decision":"yes"}|}));
          await_watches clock backend.Forge_watch_route.store 1;
          Alcotest.(check string) "the approval resumes the same watch" watch (register rpc);
          check_messages "nothing of the pause is replayed" [] rpc;
          (* the watch's event history is full: the poll that finds it so
             stops the watch, which the agent reads once in its inbox *)
          let store = backend.Forge_watch_route.store in
          let sub = List.hd (ok (Store.subscriptions store)) in
          ok (Store.stop_at_limit store sub.watch);
          let stop = "Forge watch stopped: event history limit reached for " ^ request in
          check_messages "the agent reads why its watch stopped" [ stop ] rpc;
          let status, body = owner_info ~sw ~env ~master address in
          Alcotest.(check int) "owner route status" 200 status;
          Alcotest.(check bool) "Session Info marks it stopped at the limit, without resume" true
            (J.from_string body
             = `Assoc
                 [ ("rows",
                    `List [ info_row ~tooltip:"Reviewed <change>" ~limit:true label request ]) ]);
          Alcotest.(check (pair int string)) "it cannot be resumed" (404, "not_found")
            (let answer = owner address (resume_path !grant) "{}" in
             (fst answer, error_code answer));
          check_messages "the stop is told once" [ stop ] rpc;
          List.iter
            (fun m -> ignore (watch_call rpc "ack" [ ("delivery_id", U.member "delivery_id" m) ]))
            (inbox rpc);
          check_messages "acknowledged" [] rpc;
          let asked = watch_raw rpc "register" [ ("request", `String request) ] in
          Alcotest.(check bool) "asking again waits for the owner, even with auto-approve" true
            (U.member "isError" asked <> `Bool true
             && String.length
                  (U.member "structuredContent" asked |> U.member "pending" |> U.member "id"
                  |> U.to_string)
                = 32
             && ok (Store.subscriptions store) = [])))

let unregister_watch binary forge () =
  with_front @@ fun ~dir ~raw_master:_ ~master ~config ~env ~sw ~listing ~backend_identity ->
  let phase = ref Baseline in
  let request, comment_link, _, calls, execute =
    downstream_fixture forge ~phase ~withdraw:(fun () -> ()) in
  let host = Option.get (Uri.host (Uri.of_string request)) in
  let token_file = Filename.concat (tokens_of dir) host in
  private_write token_file "fixture";
  let second = match listed ~created:2 ~nonce:new_nonce with
    | `List [`Assoc fields] -> `Assoc (("name", `String "second") :: List.remove_assoc "name" fields)
    | _ -> assert false in
  listing := `List (U.to_list !listing @ [second]);
  let clock = Eio.Stdenv.clock env in
  let time = ref 0. in
  let backend, poll = Forge_watch_runtime.prepare ~now:(fun () -> !time) ~sw ~clock
      ~conf_dir:dir ~identity:backend_identity ~wake:None ~execute
      ~auto_approve:Runtime.Every_host () |> ok_string in
  let address = serve_backend ~env ~sw config backend in
  let token = Mesh_server_auth.Master_token.session_token_issue master ~name:"second" ~nonce:new_nonce in
  let request_fields = [ ("request", `String request) ] in
  let register rpc = ignore (watch_call rpc "register" request_fields |> U.member "watch_id" |> U.to_string) in
  let unregister rpc = watch_call rpc "unregister" request_fields |> U.member "unregistered" |> U.to_int in
  let messages rpc = watch_call rpc "inbox" [] |> U.member "messages" |> U.to_list
      |> List.map (fun m -> U.member "text" m |> U.to_string) in
  with_mcp binary ~env address (issue master ~nonce:old_nonce) (fun a ->
      with_mcp binary ~env address token (fun b ->
          register a;
          register b;
          Alcotest.(check int) "both sessions watch the request" 2
            (List.length (ok (Store.subscriptions backend.store)));
          let recipient_b =
            Identity.of_json (`Assoc [ ("id", `String "second"); ("agent", `String "codex");
                                       ("created", `Int 2) ]) |> Option.get in
          Alcotest.(check bool) "A has a stored watch" true (ok (Store.has_recipient backend.store (identity 1)));
          Alcotest.(check bool) "B has a stored watch" true (ok (Store.has_recipient backend.store recipient_b));
          let before = !calls in
          Sys.remove token_file;
          Alcotest.(check int) "A unregisters even without credentials" 1 (unregister a);
          Alcotest.(check int) "repeat reports no watch" 0 (unregister a);
          Alcotest.(check bool) "A no longer has stored watch data" false
            (ok (Store.has_recipient backend.store (identity 1)));
          Alcotest.(check bool) "B retains stored watch data" true
            (ok (Store.has_recipient backend.store recipient_b));
          Alcotest.(check (list string)) "unregister never reads the forge" before !calls;
          private_write token_file "fixture";
          Alcotest.(check int) "B still watches" 1
            (List.length (ok (Store.subscriptions backend.store)));
          phase := New_events;
          time := 60.;
          poll ();
          Alcotest.(check (list string)) "A receives no notices" [] (messages a);
          Alcotest.(check (list string)) "B receives the new events"
            [ "New comment: " ^ comment_link; "Request merged: " ^ request ] (messages b)))

let change_notices binary forge () =
  with_front @@ fun ~dir ~raw_master:_ ~master ~config ~env ~sw ~listing:_ ~backend_identity ->
  let phase = ref Baseline in
  let page, _, _, _, core = downstream_fixture forge ~phase ~withdraw:(fun () -> ()) in
  let fixture_host = Option.get (Uri.host (Uri.of_string page)) in
  private_write (Filename.concat (tokens_of dir) fixture_host) "fixture";
  let clock = Eio.Stdenv.clock env in
  let step = ref 0 and now = ref 0. in
  let head () = String.make 40 (if !step = 0 then 'a' else 'b') in
  let branch () = if !step = 0 then "main" else "stable" in
  let approval () = if !step = 0 then 11 else 12 in
  let pipeline () = if !step = 0 then 21 else 22 in
  let attempt () = if !step = 3 then 2 else 1 in
  let status () =
    match (forge, !step) with
    | _, 1 -> "pending"
    | Github, _ -> "completed"
    | Gitlab, _ -> "success"
  in
  let execute ~meth ~url ~headers ~body =
    let uri = Uri.of_string url in
    let path = Uri.path uri in
    let ends suffix = String.ends_with ~suffix path in
    match forge with
    | Github when ends "/pulls/17" ->
        Ok (Printf.sprintf
              {|{"state":"open","merged":false,"head":{"sha":%S},"base":{"ref":%S,"repo":{"id":55}}}|}
              (head ()) (branch ()))
    | Github when ends "/pulls/17/reviews" ->
        Ok (Printf.sprintf {|[{"state":"APPROVED","body":"","id":%d}]|} (approval ()))
    | Github when ends "/actions/runs" ->
        Alcotest.(check (list string)) "Actions request uses the current head"
          [ head () ] (Uri.query uri |> List.assoc "head_sha");
        Ok (Printf.sprintf
              {|{"total_count":1,"workflow_runs":[{"id":%d,"head_sha":%S,"run_attempt":%d,
                  "event":"pull_request","pull_requests":[{"number":17,"base":{"repo":{"id":55}}}],
                  "status":%S,"conclusion":%s}]}|}
              (pipeline ()) (head ()) (attempt ()) (status ())
              (if !step = 1 then "null" else {|"success"|}))
    | Gitlab when ends "/merge_requests/3" ->
        Ok (Printf.sprintf {|{"state":"opened","sha":%S,"target_branch":%S}|} (head ()) (branch ()))
    | Gitlab when ends "/merge_requests/3/approvals" ->
        if !step = 2 then (
          Eio.Time.sleep clock 20.;
          Error "unresponsive approvals")
        else Ok (Printf.sprintf {|{"approved_by":[{"user":{"id":%d}}]}|} (approval ()))
    | Gitlab when ends "/merge_requests/3/pipelines" ->
        Ok (Printf.sprintf {|[{"id":%d,"status":%S}]|} (pipeline ()) (status ()))
    | _ -> core ~meth ~url ~headers ~body
  in
  let backend, poll =
    Runtime.prepare ~now:(fun () -> !now) ~sw ~clock ~conf_dir:dir
      ~identity:backend_identity ~wake:None ~execute ~auto_approve:Runtime.Every_host ()
    |> ok_string
  in
  let address = serve_backend ~env ~sw config backend in
  with_mcp binary ~env address (issue master ~nonce:old_nonce) (fun rpc ->
      ignore (watch_call rpc "register" [ ("request", `String page) ]);
      await_watches clock backend.store 1;
      let messages () = watch_call rpc "inbox" [] |> U.member "messages" |> U.to_list in
      let notices label expected =
        Alcotest.(check (list string)) label (List.sort String.compare expected)
          (messages () |> List.map (fun msg -> U.member "text" msg |> U.to_string)
           |> List.sort String.compare)
      in
      let tick ?(seconds = 60.) s =
        step := s;
        now := !now +. seconds;
        poll ()
      in
      notices "baseline is quiet" [];
      tick 1;
      let approval_link =
        match forge with Github -> page ^ "#pullrequestreview-12" | Gitlab -> page
      in
      let changes =
        [ "Head commit changed: " ^ page; "Target branch changed: " ^ page;
          "Request approved: " ^ approval_link ]
      in
      notices "push, target and approval are delivered while CI waits" changes;
      tick 2;
      let result = (match forge with Github -> "Workflow run" | Gitlab -> "Pipeline") ^
                   " 22 success: " ^ page in
      let first_completion = result :: changes in
      notices "completed CI has one result" first_completion;
      tick 3;
      let expected_after_retry =
        match forge with Github -> result :: first_completion | Gitlab -> first_completion
      in
      notices "only a distinct completed attempt can add a result" expected_after_retry;
      tick ~seconds:120. 3;
      notices "repeated polls deliver each notice once" expected_after_retry)

let named_accounts binary forge () =
  with_front @@ fun ~dir ~raw_master:_ ~master ~config ~env ~sw:_ ~listing:_ ~backend_identity ->
  let tokens = tokens_of dir in
  let phase = ref Baseline in
  let url, _, _, calls, fixture = downstream_fixture forge ~phase ~withdraw:(fun () -> ()) in
  let host = Option.get (Uri.host (Uri.of_string url)) in
  let path account =
    let account_dir = Filename.concat tokens ("@" ^ account) in
    private_directory account_dir;
    Filename.concat account_dir host
  in
  let home = path "home" and work = path "work" in
  private_write home "fixture-home";
  private_write work "fixture-work";
  private_write (Filename.concat tokens host) "fixture-default";
  let sent = ref [] in
  let execute ~meth ~url ~headers ~body =
    let auth =
      List.find_map (fun (name, value) ->
          match String.lowercase_ascii name with
          | "private-token" | "authorization" -> Some value
          | _ -> None) headers
      |> Option.value ~default:""
    in
    let token = List.hd (List.rev (String.split_on_char ' ' auth)) in
    sent := token :: !sent;
    fixture ~meth ~url ~headers ~body
  in
  let clock = Eio.Stdenv.clock env in
  let time = ref 0. in
  let with_server f =
    Eio.Switch.run @@ fun sw ->
    let backend, poll =
      Runtime.prepare ~now:(fun () -> !time) ~sw ~clock ~conf_dir:dir ~identity:backend_identity
        ~wake:None ~execute ~auto_approve:Runtime.Every_host () |> ok_string
    in
    let address = serve_backend ~env ~sw config backend in
    let owner action body =
      owner_post ~sw ~env ~credential:(`Cookie master) address action body
    in
    with_mcp binary ~env address (issue master ~nonce:old_nonce) (fun rpc ->
        f backend poll owner address sw rpc)
  in
  let chosen account = [ ("request", `String url); ("account", `String account) ] in
  let register account rpc = watch_call rpc "register" (chosen account) in
  let pending account rpc = register account rpc |> U.member "pending" |> U.member "id" |> U.to_string in
  let watch account rpc = register account rpc |> U.member "watch_id" |> U.to_string in
  let inbox rpc = watch_call rpc "inbox" [] |> U.member "messages" |> U.to_list in
  let notice_accounts rpc =
    inbox rpc
    |> List.map (fun entry -> U.member "account" entry |> U.to_string)
    |> List.sort_uniq String.compare
  in
  let notice_ids account rpc =
    inbox rpc
    |> List.filter_map (fun entry ->
           if U.member "account" entry = `String account then
             Some (U.member "delivery_id" entry |> U.to_string)
           else None)
    |> List.sort String.compare
  in
  let check_credential account =
    Alcotest.(check (list string)) "only the selected account reached the forge"
      [ account ] (List.sort_uniq String.compare !sent);
    sent := []
  in
  let home_id, work_watch =
    with_server (fun backend poll owner address sw rpc ->
        let home_id = pending "home" rpc and work_id = pending "work" rpc in
        Alcotest.(check bool) "same URL gives distinct approval requests" true (home_id <> work_id);
        let malformed = watch_raw rpc "register" (chosen "../work") in
        Alcotest.(check bool) "malformed aliases return invalid_request" true
          (U.member "isError" malformed = `Bool true
           && (U.member "structuredContent" malformed |> U.member "error") = `String "invalid_request");
        let duplicated = watch_raw rpc "register" (chosen "work" @ [ ("account", `String "home") ]) in
        Alcotest.(check bool) "duplicate aliases are rejected" true
          (U.member "isError" duplicated = `Bool true);
        let inaccessible = path "inaccessible" in
        private_write inaccessible "fixture-inaccessible";
        Unix.chmod inaccessible 0o000;
        private_write (path "empty") "";
        Unix.symlink home (path "link");
        Unix.symlink (Filename.dirname home) (Filename.concat tokens "@linked-dir");
        List.iter (fun alias ->
            let refused = watch_raw rpc "register" (chosen alias) in
            Alcotest.(check bool) "unusable credentials cannot create pending grants" true
              ((U.member "structuredContent" refused |> U.member "error") =
               `String "forge_unconfigured"))
          [ "inaccessible"; "empty"; "link"; "linked-dir" ];
        let missing = watch_raw rpc "register" (chosen "unconfigured") in
        Alcotest.(check bool) "missing account never falls back to default" true
          (U.member "structuredContent" missing |> U.member "error" = `String "forge_unconfigured");
        Alcotest.(check int) "pending permission never reads the forge" 0 (List.length !calls);
        let rows = Forge_watch_route.requests backend |> ok |> U.to_list in
        Alcotest.(check bool) "pending rows expose a bare URL and explicit alias" true
          (List.for_all (fun row -> U.member "request" row = `String url) rows
           && List.sort String.compare (List.map (fun row -> U.member "account" row |> U.to_string) rows)
              = [ "home"; "work" ]);
        Alcotest.(check int) "legacy browser cannot approve a named request" 400
          (fst (owner (decision_path home_id) {|{"decision":"yes"}|}));
        Alcotest.(check int) "wrong alias cannot approve a named request" 400
          (fst (owner (decision_path home_id) {|{"decision":"yes","account":"work"}|}));
        Alcotest.(check int) "rejected decisions never read the forge" 0 (List.length !calls);
        Alcotest.(check int) "approve work" 200
          (fst (owner (decision_path work_id) {|{"decision":"yes","account":"work"}|}));
        await_watches clock backend.store 1;
        check_credential "fixture-work";
        let work_watch = watch "work" rpc in
        Alcotest.(check int) "deny only home" 200
          (fst (owner (decision_path home_id) {|{"decision":"no","account":"home"}|}));
        let refusal = watch_raw rpc "register" (chosen "home") in
        Alcotest.(check bool) "only home reports the refusal" true
          (U.member "isError" refusal = `Bool true
           && U.member "error" (U.member "structuredContent" refusal) = `String "refused");
        Alcotest.(check string) "work watch survives home denial" work_watch (watch "work" rpc);
        Alcotest.(check (list string)) "denial and retries send no request" [] !sent;
        time := 60.;
        poll ();
        check_credential "fixture-work";
        let next_home_id = pending "home" rpc in
        Alcotest.(check bool) "home must obtain a fresh approval" true
          (next_home_id <> home_id);
        Alcotest.(check int) "approve home" 200
          (fst (owner (decision_path next_home_id) {|{"decision":"yes","account":"home"}|}));
        await_watches clock backend.store 2;
        check_credential "fixture-home";
        Alcotest.(check bool) "same URL gives distinct watch IDs" true
          (watch "home" rpc <> work_watch);
        let code, body = owner_info ~sw ~env ~master address in
        let rows = J.from_string body |> U.member "rows" |> U.to_list in
        Alcotest.(check bool) "Info carries both labels and the original URL" true
          (code = 200
           && List.for_all (fun row -> U.member "url" row = `String url) rows
           && List.sort String.compare (List.map (fun row -> U.member "account" row |> U.to_string) rows)
              = [ "home"; "work" ]);
        (next_home_id, work_watch))
  in
  with_server (fun backend poll owner _ _ rpc ->
      Alcotest.(check string) "work watch survives restart" work_watch (watch "work" rpc);
      private_write work "fixture-rotated";
      phase := New_events;
      time := 180.;
      poll ();
      Alcotest.(check (list string)) "each credential polls freely after restart"
        [ "fixture-home"; "fixture-rotated" ] (List.sort_uniq String.compare !sent);
      sent := [];
      Alcotest.(check (list string)) "both accounts can collect independent events"
        [ "home"; "work" ] (notice_accounts rpc);
      let watch_handle id =
        ok (Store.subscriptions backend.store)
        |> List.find_map (fun (sub : Store.subscription) ->
               if Store.id sub.watch = id then Some sub.watch else None)
        |> Option.get
      in
      let home_handle = watch_handle (watch "home" rpc)
      and work_handle = watch_handle work_watch in
      let home_ids = notice_ids "home" rpc and work_ids = notice_ids "work" rpc in
      let claim_wake handle at =
        ok (Store.claim_notice_wake backend.store handle ~now:at)
        |> Option.map (fun (_, ids, _) -> List.sort String.compare ids)
      in
      let check_wake = Alcotest.(check (option (list string))) in
      check_wake "home wake claims only its own deliveries" (Some home_ids)
        (claim_wake home_handle !time);
      let acknowledged, unread =
        match home_ids with
        | [ first; second ] -> (first, second)
        | _ -> Alcotest.fail "expected two home deliveries"
      in
      ignore (watch_call rpc "ack" [ ("delivery_id", `String acknowledged) ]);
      Alcotest.(check (list string)) "acknowledging home leaves work deliveries unread"
        work_ids (notice_ids "work" rpc);
      Alcotest.(check (list string)) "only the unacknowledged home delivery remains"
        [ unread ] (notice_ids "home" rpc);
      check_wake "work still independently claims only its own wake deliveries"
        (Some work_ids) (claim_wake work_handle !time);
      check_wake "only the unread home delivery can wake after the lease expires"
        (Some [ unread ]) (claim_wake home_handle (!time +. 3600.));
      Alcotest.(check int) "stop only home" 200 (fst (owner (revoke_path home_id) "{}"));
      await_watches clock backend.store 1;
      Alcotest.(check (list string)) "revocation hides the unread home delivery"
        [] (notice_ids "home" rpc);
      Alcotest.(check (list string)) "work deliveries remain after revoking home"
        work_ids (notice_ids "work" rpc);
      Alcotest.(check int) "legacy browser cannot resume a named watch" 400
        (fst (owner (resume_path home_id) "{}"));
      Alcotest.(check int) "wrong alias cannot resume a named watch" 400
        (fst (owner (resume_path home_id) {|{"account":"work"}|}));
      Alcotest.(check int) "resume accepts the same alias" 200
        (fst (owner (resume_path home_id) {|{"account":"home"}|}));
      await_watches clock backend.store 2;
      check_credential "fixture-home";
      Alcotest.(check int) "stop home again" 200 (fst (owner (revoke_path home_id) "{}"));
      Unix.unlink work;
      time := 3780.;
      poll ();
      Alcotest.(check (list string)) "missing selected token sends no fallback request" [] !sent)

let credentials_path = "/api/forge-watch/credentials"

let credential_get h auth =
  http ~sw:h.sw ~net:(Eio.Stdenv.net h.env) ~clock:(Eio.Stdenv.clock h.env) h.address
    (Printf.sprintf "GET %s HTTP/1.1\r\nHost: localhost\r\n%sConnection: close\r\n\r\n"
       credentials_path auth)

let credential_list h =
  let code, body = credential_get h ("Cookie: mesh_auth=" ^ cookie h.master ^ "\r\n") in
  Alcotest.(check int) "owner enumeration" 200 code;
  J.from_string body |> U.member "credentials" |> U.to_list

let renewal_body ?token h ~host account =
  let row =
    List.find
      (fun row -> U.member "host" row = `String host
                  && U.member "account" row = Option.fold ~none:`Null ~some:(fun a -> `String a) account)
      (credential_list h)
  in
  let fields = U.to_assoc row in
  J.to_string (`Assoc (fields @ Option.fold ~none:[] ~some:(fun t -> [ "token", `String t ]) token))

let credential_post h ?(credential = `Cookie h.master) ?(origin = "http://localhost") ?content_type body =
  owner_post ~sw:h.sw ~env:h.env ~credential ~origin ?content_type h.address
    (credentials_path ^ "/renew") body

let forge_post h ?(credential = `Cookie h.master) path body =
  owner_post ~sw:h.sw ~env:h.env ~credential ~origin:"http://localhost" h.address path body

let configuration_get h =
  http ~sw:h.sw ~net:(Eio.Stdenv.net h.env) ~clock:(Eio.Stdenv.clock h.env) h.address
    ("GET /api/forge-watch/configuration HTTP/1.1\r\nHost: localhost\r\nCookie: mesh_auth="
     ^ cookie h.master ^ "\r\nConnection: close\r\n\r\n")

let credential_error label status code response =
  Alcotest.(check int) label status (fst response);
  let expected = J.to_string (`Assoc [ "ok", `Bool false; "error", `String code ]) in
  Alcotest.(check string) label expected (snd response)

let renewal_requests () =
  let module Credentials = Forge_watch_credentials in
  let check operation meth url body auth_header auth_value =
    let actual_meth, actual_url, actual_body, headers = Credentials.request operation in
    Alcotest.(check bool) "fixed HTTP method" true (actual_meth = meth);
    Alcotest.(check string) "fixed HTTPS destination" url actual_url;
    Alcotest.(check (option string)) "fixed body" body actual_body;
    let headers = headers "fixture" in
    Alcotest.(check (option string)) "provider-specific authentication header"
      (Some auth_value) (List.assoc_opt auth_header headers);
    if Option.is_some body then
      Alcotest.(check (option string)) "JSON rotation body"
        (Some "application/json") (List.assoc_opt "Content-Type" headers)
  in
  check Credentials.Github_user `GET "https://api.github.com/user"
    None "Authorization" "Bearer fixture";
  check Credentials.Gitlab_self `GET "https://gitlab.com/api/v4/personal_access_tokens/self"
    None "PRIVATE-TOKEN" "fixture";
  check (Credentials.Gitlab_rotate "1970-04-01") `POST
    "https://gitlab.com/api/v4/personal_access_tokens/self/rotate"
    (Some {|{"expires_at":"1970-04-01"}|}) "PRIVATE-TOKEN" "fixture"

let renew_github () =
  let calls = ref [] and during = ref (fun () -> ()) in
  let renew operation ~token =
    Alcotest.(check bool) "only authenticated user lookup"
      true (operation = Forge_watch_credentials.Github_user);
    calls := !calls @ [ token ];
    !during ();
    match token with
    | "ghp_fixture" | "github_pat_fixture_new" -> Ok (200, {|{"id":42,"login":"fixture-user"}|})
    | "ghp_fixture_other_user" -> Ok (200, {|{"id":43}|})
    | _ -> Ok (401, "a fixture secret from the forge")
  in
  with_runtime ~renew (fun h ->
      Unix.chmod h.tokens 0o755;
      let target = Filename.concat h.tokens "github.com" in
      private_write target "ghp_fixture";
      let alias = Filename.concat h.tokens "@work" in
      private_directory alias;
      private_write (Filename.concat alias "github.com") "fixture-other";
      Unix.symlink target (Filename.concat h.tokens "gitlab.com");
      private_write (Filename.concat h.tokens "elsewhere.example") "fixture-elsewhere";
      let rows = credential_list h in
      Alcotest.(check int) "default and named public credentials only" 2 (List.length rows);
      Alcotest.(check bool) "responses expose only selection and revision" true
        (List.for_all (fun row ->
             let keys = U.to_assoc row |> List.map fst |> List.sort String.compare in
             keys = [ "host"; "revision" ] || keys = [ "account"; "host"; "revision" ]) rows);
      let proposal token = renewal_body ~token h ~host:"github.com" None in
      let body = proposal "github_pat_fixture_new" in
      let session = issue h.master ~nonce:old_nonce in
      Alcotest.(check int) "session token cannot list credentials" 401
        (fst (credential_get h ("Authorization: MeshSession " ^ session ^ "\r\n")));
      Alcotest.(check int) "session token cannot renew" 401
        (fst (credential_post h ~credential:(`Session session) body));
      Alcotest.(check int) "anonymous browser cannot renew" 401
        (fst (credential_post h ~credential:`Nothing body));
      Alcotest.(check int) "foreign origin cannot renew" 403
        (fst (credential_post h ~origin:"https://another.example" body));
      credential_error "origin must be explicit" 403 "denied"
        (credential_post h ~origin:"" body);
      credential_error "media type must be JSON" 415 "invalid_fields"
        (credential_post h ~content_type:"text/plain" body);
      Alcotest.(check int) "duplicate Origin cannot renew" 403
        (fst (credential_post h ~origin:"http://localhost\r\nOrigin: http://localhost" body));
      credential_error "foreign token format rejected before upstream" 400 "invalid_fields"
        (credential_post h (proposal "fixture-wrong-forge"));
      let duplicate = "{\"host\":\"github.com\"," ^ String.sub body 1 (String.length body - 1) in
      credential_error "duplicate keys are refused" 400 "invalid_fields" (credential_post h duplicate);
      credential_error "cap enforced" 413 "too_large" (credential_post h (String.make 8193 'x'));
      Alcotest.(check int) "rejected requests send nothing" 0 (List.length !calls);
      credential_error "different identity" 422 "github_account_mismatch"
        (credential_post h (proposal "ghp_fixture_other_user"));
      credential_error "invalid replacement is sanitized" 422 "github_token_rejected"
        (credential_post h (proposal "ghp_fixture_rejected"));
      credential_error "reuse cannot renew expiry" 422 "github_token_rejected"
        (credential_post h (proposal "ghp_fixture"));
      let inode = (Unix.stat target).st_ino in
      calls := [];
      during := (fun () ->
          during := (fun () -> ());
          credential_error "concurrent renewal fails before transport" 409 "renewal_busy"
            (credential_post h body));
      Alcotest.(check int) "verified replacement is installed" 200 (fst (credential_post h body));
      Alcotest.(check (list string)) "both tokens used only for identity checks"
        [ "ghp_fixture"; "github_pat_fixture_new" ] !calls;
      Alcotest.(check int) "replacement mode" 0o600 (Unix.stat target).st_perm;
      Alcotest.(check bool) "credential replaced atomically" true ((Unix.stat target).st_ino <> inode);
      Alcotest.(check string) "polling reads new credential" "github_pat_fixture_new"
        (ok (Runtime.token ~tokens_dir:h.tokens ~account:None "github.com"));
      credential_error "replayed proposal cannot replace the file" 409 "credential_changed"
        (credential_post h body);
      let changed = proposal "ghp_fixture_rejected" in
      private_write target "fixture-manual-change";
      credential_error "stale proposal after local change" 409 "credential_changed"
        (credential_post h changed);
      credential_error "unverifiable old token disables renewal" 422 "github_identity_unverified"
        (credential_post h (proposal "github_pat_fixture_new"));
      Alcotest.(check string) "keep manually configured token" "fixture-manual-change"
        (ok (Runtime.token ~tokens_dir:h.tokens ~account:None "github.com")))

let renew_gitlab () =
  let ready = {|{"active":true,"scopes":["read_api","self_rotate"]}|} in
  let preflight = ref (fun _ -> Ok (200, ready))
  and rotate = ref (fun () -> Ok (200, {|{"token":"fixture-rotated"}|}))
  and posts = ref 0 in
  let renew operation ~token =
    match operation with
    | Forge_watch_credentials.Gitlab_self -> !preflight token
    | Forge_watch_credentials.Gitlab_rotate date ->
        Alcotest.(check string) "rotation uses the configured current token" "fixture-gitlab" token;
        Alcotest.(check string) "expiry is 90 UTC days later" "1970-04-01" date;
        incr posts;
        !rotate ()
    | Forge_watch_credentials.Github_user -> Alcotest.fail "unexpected GitHub request"
  in
  with_runtime ~renew (fun h ->
      let alias = Filename.concat h.tokens "@work" in
      private_directory alias;
      let target = Filename.concat alias "gitlab.com"
      and recovery = Filename.concat alias ".gitlab.com.renewal" in
      private_write target "fixture-gitlab";
      let body () = renewal_body h ~host:"gitlab.com" (Some "work") in
      let original = body () in
      preflight := (fun _ -> Ok (200, {|{"active":true,"scopes":["read_api"]}|}));
      credential_error "missing rotation scope" 422 "gitlab_rotation_rejected"
        (credential_post h original);
      Alcotest.(check int) "failed preflight causes no POST" 0 !posts;
      Alcotest.(check bool) "failed preflight cleans staging" false (Sys.file_exists recovery);
      preflight := (fun _ ->
          Unix.rename recovery (recovery ^ ".moved");
          private_write recovery "fixture-unrelated-file";
          Ok (200, ready));
      credential_error "replaced staging prevents upstream mutation" 503 "gitlab_recovery_required"
        (credential_post h original);
      Alcotest.(check int) "replaced stage causes no POST" 0 !posts;
      Alcotest.(check string) "another actor's file is preserved" "fixture-unrelated-file"
        (In_channel.with_open_bin recovery In_channel.input_all);
      Unix.unlink recovery;
      preflight := (fun _ -> Ok (200, ready));
      Alcotest.(check int) "GitLab self-rotation installs new token" 200 (fst (credential_post h original));
      Alcotest.(check int) "exactly one POST" 1 !posts;
      Alcotest.(check int) "replacement mode" 0o600 (Unix.stat target).st_perm;
      Alcotest.(check bool) "successful install moves staging file" false (Sys.file_exists recovery);
      let selected = Some (Option.get (Mesh_forge_watch_api.account "work")) in
      let read () = ok (Runtime.token ~tokens_dir:h.tokens ~account:selected "gitlab.com") in
      Alcotest.(check string) "watch reads replacement via selected alias" "fixture-rotated" (read ());
      credential_error "old browser revision cannot rotate a newer token" 409 "credential_changed"
        (credential_post h original);
      Alcotest.(check int) "no second POST" 1 !posts;
      private_write target "fixture-gitlab";
      rotate := (fun () -> Error ());
      credential_error "network loss is an unknown rotation outcome" 502 "gitlab_rotation_unknown"
        (credential_post h (body ()));
      Alcotest.(check int) "one attempted POST" 2 !posts;
      Alcotest.(check int) "unknown outcome retains a full-size reservation" 4096
        (Unix.stat recovery).st_size;
      let padded = In_channel.with_open_bin recovery In_channel.input_all in
      Alcotest.(check bool) "reservation is distinguishable from a token" true
        (String.starts_with ~prefix:"\000Mesh GitLab renewal reservation" padded
         && padded.[String.length padded - 1] = '\000');
      credential_error "unknown outcome blocks subsequent rotation" 503 "gitlab_recovery_required"
        (credential_post h (body ()));
      Alcotest.(check int) "no retry while recovery is required" 2 !posts;
      Unix.unlink recovery;
      rotate := (fun () ->
          private_write target "fixture-manual-replacement";
          Ok (200, {|{"token":"fixture-for-recovery"}|}));
      credential_error "manual change after POST keeps recovered token" 503 "gitlab_recovery_required"
        (credential_post h (body ()));
      Alcotest.(check string) "manual credential preserved" "fixture-manual-replacement" (read ());
      Alcotest.(check int) "recovery marker is private" 0o600 (Unix.stat recovery).st_perm;
      Alcotest.(check string) "recovery retains returned token" "fixture-for-recovery\n"
        (In_channel.with_open_bin recovery In_channel.input_all);
      Alcotest.(check int) "watch GET transport was never used for renewals" 0 (List.length !(h.calls)))

let gitlab_tokens_are_independently_renewable () =
  let module Credentials = Forge_watch_credentials in
  let calls = ref [] and posts = ref [] in
  let during_lookup = ref (fun () -> ()) in
  let renew operation ~token =
    match operation with
    | Credentials.Gitlab_self ->
        calls := token :: !calls;
        !during_lookup ();
        Ok (200, {|{"active":true,"scopes":["self_rotate"]}|})
    | Credentials.Gitlab_rotate _ ->
        posts := token :: !posts;
        if token = "fixture-shared" then Error ()
        else Ok (200, {|{"token":"fixture-work-renewed"}|})
    | Credentials.Github_user -> Alcotest.fail "unexpected GitHub request"
  in
  with_runtime ~renew (fun h ->
      let work = Filename.concat h.tokens "@work" in
      private_directory work;
      let default = Filename.concat h.tokens "gitlab.com" in
      let named = Filename.concat work "gitlab.com" in
      private_write default "fixture-shared";
      private_write named "fixture-shared\n";
      let rotate account = credential_post h (renewal_body h ~host:"gitlab.com" account) in
      credential_error "default token is shared" 409 "gitlab_shared_credential" (rotate None);
      credential_error "named token is shared" 409 "gitlab_shared_credential" (rotate (Some "work"));
      Alcotest.(check bool) "duplicates were rejected before contacting GitLab" true
        (!calls = [] && !posts = []);
      Alcotest.(check bool) "rejecting duplicates never reserves a marker" false
        (Sys.file_exists (Filename.concat h.tokens ".gitlab.com.renewal")
         || Sys.file_exists (Filename.concat work ".gitlab.com.renewal"));
      private_write named "fixture-invalid token";
      credential_error "an unreadable configured token blocks the rotation" 503
        "credential_write_failed" (rotate None);
      Alcotest.(check bool) "unreadable inventory also avoids GitLab" true (!calls = [] && !posts = []);
      private_write named "fixture-work";
      during_lookup := (fun () -> private_write named "fixture-shared");
      credential_error "a duplicate added during the lookup prevents the POST" 409
        "gitlab_shared_credential" (rotate None);
      Alcotest.(check (list string)) "duplicate introduced after preflight never reached POST" [] !posts;
      during_lookup := (fun () -> ());
      private_write named "fixture-work";
      credential_error "default rotation loses the response" 502 "gitlab_rotation_unknown" (rotate None);
      private_write named "fixture-shared";
      credential_error "another alias cannot repeat the uncertain rotation" 409
        "gitlab_shared_credential" (rotate (Some "work"));
      private_write named "fixture-work";
      Alcotest.(check int) "a different token is still renewable" 200 (fst (rotate (Some "work")));
      Alcotest.(check (list string)) "only distinct tokens reached POST"
        [ "fixture-shared"; "fixture-work" ] (List.rev !posts))

let gitlab_reservation_and_cleanup () =
  let module Credentials = Forge_watch_credentials in
  let fail_reservation = ref false and fail_unlink = ref false and fail_after_unlink = ref false in
  let marker_unlinked = ref false and reject = ref false and marker = ref "" in
  let during_sync = ref (fun () -> ()) in
  let maximum_token = String.make 4095 'x' in
  let calls = ref 0 and posts = ref 0 in
  let sync_file fd =
    if !fail_reservation then (
      Alcotest.(check int) "the injected sync failure happens after a full preflight write"
        4096 (Unix.fstat fd).st_size;
      raise (Unix.Unix_error (Unix.ENOSPC, "fsync", "")));
    Unix.fsync fd
  in
  let unlink_marker path =
    if !fail_unlink then raise (Unix.Unix_error (Unix.EACCES, "unlink", ""));
    Unix.unlink path;
    marker_unlinked := true
  in
  let sync_dir fd =
    if !fail_after_unlink && !marker_unlinked then
      raise (Unix.Unix_error (Unix.EIO, "fsync", ""));
    !during_sync ();
    Unix.fsync fd
  in
  let renew operation ~token:_ =
    incr calls;
    match operation with
    | Credentials.Gitlab_self -> Ok (200, {|{"active":true,"scopes":["self_rotate"]}|})
    | Credentials.Gitlab_rotate _ ->
        incr posts;
        Alcotest.(check int) "entire reservation exists before the POST" 4096 (Unix.stat !marker).st_size;
        if !reject then Ok (403, "{}")
        else Ok (200, Yojson.Safe.to_string (`Assoc [ "token", `String maximum_token ]))
    | Credentials.Github_user -> Alcotest.fail "unexpected GitHub request"
  in
  with_runtime ~credential:false (fun h ->
      let read = Runtime.token ~tokens_dir:h.tokens in
      let credentials =
        Credentials.make ~sync_file ~sync_dir ~unlink_marker ~tokens_dir:h.tokens
          ~read ~now:h.backend.now ~identity:h.backend.identity renew
      in
      let address = serve_backend ~env:h.env ~sw:h.sw h.config { h.backend with credentials } in
      let h = { h with address } in
      let target = Filename.concat h.tokens "gitlab.com" in
      marker := Filename.concat h.tokens ".gitlab.com.renewal";
      let old = "fixture-gitlab" in
      let install_old () = private_write target old in
      let rotate () = credential_post h (renewal_body h ~host:"gitlab.com" None) in
      let unchanged () =
        Alcotest.(check string) "the old credential remains in use" old (ok (read ~account:None "gitlab.com"))
      in
      install_old ();
      fail_reservation := true;
      credential_error "failed reservation is rejected before transport" 503
        "credential_write_failed" (rotate ());
      Alcotest.(check int) "no forge request when reservation fails" 0 !calls;
      Alcotest.(check bool) "failed reservation was removed" false (Sys.file_exists !marker);
      unchanged ();
      fail_unlink := true;
      credential_error "failed reservation cleanup needs recovery" 503
        "gitlab_recovery_required" (rotate ());
      Alcotest.(check bool) "failed cleanup keeps the marker" true (Sys.file_exists !marker);
      fail_reservation := false;
      credential_error "retained marker blocks another attempt" 503
        "gitlab_recovery_required" (rotate ());
      Alcotest.(check int) "no forge request when cleanup was blocked" 0 !calls;
      Unix.unlink !marker;

      reject := true;
      credential_error "upstream rejection with failed cleanup needs recovery" 503
        "gitlab_recovery_required" (rotate ());
      Alcotest.(check int) "one refused POST" 1 !posts;
      unchanged ();
      Unix.unlink !marker;

      reject := false;
      credential_error "installed token with leftover marker reports cleanup separately" 503
        "gitlab_marker_cleanup_required" (rotate ());
      Alcotest.(check int) "the exactly maximum-size token is installed" 4095
        (String.length (ok (read ~account:None "gitlab.com")));
      Alcotest.(check bool) "marker contains only the recovered token and its newline" true
        (In_channel.with_open_bin !marker In_channel.input_all = maximum_token ^ "\n");
      credential_error "installed credential is not rotated again while marker remains" 503
        "gitlab_recovery_required" (rotate ());
      Alcotest.(check int) "the retained marker blocks a repeat POST" 2 !posts;
      Unix.unlink !marker;

      install_old ();
      fail_unlink := false;
      marker_unlinked := false;
      fail_after_unlink := true;
      credential_error "unconfirmed directory sync after cleanup is not success" 503
        "gitlab_marker_cleanup_required" (rotate ());
      Alcotest.(check bool) "checked unlink ran before the directory sync failed" true
        (!marker_unlinked && not (Sys.file_exists !marker));
      Alcotest.(check bool) "replacement still installed" true
        (ok (read ~account:None "gitlab.com") = maximum_token);

      install_old ();
      fail_after_unlink := false;
      during_sync := (fun () ->
          if read ~account:None "gitlab.com" = Ok maximum_token then (
            Unix.rename !marker (!marker ^ ".moved");
            private_write !marker "fixture-foreign-marker"));
      credential_error "post-install cleanup preserves a substituted marker" 503
        "gitlab_marker_cleanup_required" (rotate ());
      Alcotest.(check string) "the other actor's marker is preserved" "fixture-foreign-marker"
        (In_channel.with_open_bin !marker In_channel.input_all);
      Alcotest.(check int) "no provider retries" 4 !posts)

let renewal_durability_unknown () =
  let module Credentials = Forge_watch_credentials in
  let fail_sync = ref true and posts = ref 0 in
  let sync_dir fd =
    if !fail_sync then raise (Unix.Unix_error (Unix.EIO, "fsync", ""));
    Unix.fsync fd
  in
  let renew operation ~token:_ =
    match operation with
    | Credentials.Github_user -> Ok (200, {|{"id":42}|})
    | Credentials.Gitlab_self -> Ok (200, {|{"active":true,"scopes":["self_rotate"]}|})
    | Credentials.Gitlab_rotate _ ->
        incr posts;
        fail_sync := true;
        Ok (200, {|{"token":"fixture-rotated"}|})
  in
  with_runtime ~credential:false (fun h ->
      let read = Runtime.token ~tokens_dir:h.tokens in
      let credentials =
        Credentials.make ~sync_dir ~tokens_dir:h.tokens ~read ~now:h.backend.now
          ~identity:h.backend.identity renew in
      let backend = { h.backend with credentials } in
      let address = serve_backend ~env:h.env ~sw:h.sw h.config backend in
      let h = { h with address } in
      let github = Filename.concat h.tokens "github.com" in
      let gitlab = Filename.concat h.tokens "gitlab.com" in
      let marker = Filename.concat h.tokens ".gitlab.com.renewal" in
      private_write github "ghp_fixture";
      private_write gitlab "fixture-gitlab";
      credential_error "GitHub reports unconfirmed durability after publication"
        503 "credential_durability_unknown"
        (credential_post h (renewal_body ~token:"ghp_fixture_new" h ~host:"github.com" None));
      Alcotest.(check string) "GitHub replacement is visible" "ghp_fixture_new"
        (read ~account:None "github.com" |> ok);
      fail_sync := false;
      let rotate () = credential_post h (renewal_body h ~host:"gitlab.com" None) in
      credential_error "GitLab reports unconfirmed durability after publication"
        503 "credential_durability_unknown" (rotate ());
      Alcotest.(check string) "GitLab replacement is visible" "fixture-rotated"
        (read ~account:None "gitlab.com" |> ok);
      Alcotest.(check int) "retained marker is private" 0o600 (Unix.stat marker).st_perm;
      Alcotest.(check string) "retained marker contains the replacement" "fixture-rotated\n"
        (In_channel.with_open_bin marker In_channel.input_all);
      fail_sync := false;
      credential_error "retained marker prevents another rotation" 503 "gitlab_recovery_required"
        (rotate ());
      Alcotest.(check int) "only the original POST reached GitLab" 1 !posts)

let project_response ?(revision = String.make 64 'b') op fields =
  Host_request.Reply (`Assoc ([
      ("kind", `String "mesh-project-reply"); ("version", `Int 1); ("op", `String op);
      ("boot", `String (String.make 64 'a')); ("machine_id", `String "fixture-machine");
      ("revision", `String ("cfg1_" ^ revision)); ("status", `String "ok");
    ] @ fields))

let fixture_project_title = String.concat "" (List.init 120 (fun _ -> "漢"))

let cancelled_credential_lock () =
  let module Credentials = Forge_watch_credentials in
  List.iter (fun replacing ->
      with_runtime ~credential:false (fun h ->
          let identity = { h.backend.identity with blocking = (fun f -> Eio_unix.run_in_systhread f) } in
          (* POSIX record locks belong to the process. Checking from the
             parent could succeed even if the cancelled request leaked its fd. *)
          let probe state =
            Eio.Process.run (Eio.Stdenv.process_mgr h.env)
              [Sys.executable_name; "--probe-renewal-lock"; Filename.concat h.tokens ".renewal.lock"; state]
          in
          let reached = ref false in
          let run ctx =
            let send _ ~token:_ =
              probe "held";
              reached := true;
              Eio.Cancel.cancel ctx Exit;
              Eio.Fiber.check ();
              Alcotest.fail "request was not cancelled"
            in
            let credentials = Credentials.make ~tokens_dir:h.tokens
                ~read:(Runtime.token ~tokens_dir:h.tokens) ~now:h.backend.now ~identity send in
            if replacing then (
              private_write (Filename.concat h.tokens "gitlab.com") "fixture-gitlab-old";
              let item = List.hd (credentials.list ()) in
              credentials.replace_gitlab ~account:None ~revision:item.revision ~token:"fixture-gitlab-new")
            else credentials.add ~host:"github.com" ~account:None ~token:"ghp_fixture"
          in
          match Eio.Cancel.sub run with
          | exception Eio.Cancel.Cancelled _ ->
              Alcotest.(check bool) "cancelled during identity lookup" true !reached;
              probe "free"
          | _ -> Alcotest.fail "expected cancellation"))
    [false; true]

let account_directory_sync_retry () =
  let module Credentials = Forge_watch_credentials in
  with_runtime ~credential:false (fun h ->
      let account = Some (Option.get (Mesh_forge_watch_api.account "work")) in
      let host = "github.com" in
      let dir = Forge_watch_provider.token_dir ~tokens_dir:h.tokens account in
      let target = Filename.concat dir host in
      let parent = Unix.stat h.tokens in
      let attempts = ref 0 in
      let sync_dir fd =
        let st = Unix.fstat fd in
        if st.st_dev = parent.st_dev && st.st_ino = parent.st_ino then (
          incr attempts;
          if !attempts <= 2 then raise (Unix.Unix_error (Unix.EIO, "fixture", "")));
        Unix.fsync fd
      in
      let read = Runtime.token ~tokens_dir:h.tokens in
      let credentials = Credentials.make ~sync_dir ~tokens_dir:h.tokens ~read
          ~now:h.backend.now ~identity:h.backend.identity (fun _ ~token:_ -> Ok (200, {|{"id":1}|})) in
      let add () = credentials.add ~host ~account ~token:"ghp_fixture" in
      Alcotest.(check bool) "failed parent sync after mkdir" true (add () = Error Credentials.Write_failed);
      Alcotest.(check bool) "account directory remains visible" true (Sys.is_directory dir);
      Alcotest.(check bool) "existing directory needs parent sync on retry" true
        (add () = Error Credentials.Write_failed);
      Alcotest.(check bool) "no credential published before parent sync" false (Sys.file_exists target);
      Alcotest.(check bool) "retry after parent sync succeeds" true (add () = Ok ());
      Alcotest.(check int) "parent synced on each attempt" 3 !attempts;
      Alcotest.(check bool) "credential readable" true (read ~account host = Ok "ghp_fixture"))

let publication_failures () =
  let module Credentials = Forge_watch_credentials in
  List.iter (fun replace ->
      with_runtime ~credential:false (fun h ->
          let attempts = ref 0 and staging = ref "" in
          let unlink_stage path =
            incr attempts;
            staging := path;
            if replace && !attempts = 1 then (
              Unix.unlink path;
              Out_channel.with_open_bin path (fun out -> output_string out "replacement"));
            raise (Unix.Unix_error (Unix.EIO, "fixture", ""))
          in
          let credentials = Credentials.make ~unlink_stage ~tokens_dir:h.tokens
              ~read:(Runtime.token ~tokens_dir:h.tokens) ~now:h.backend.now ~identity:h.backend.identity
              (fun _ ~token:_ -> Ok (200, {|{"id":1}|})) in
          Alcotest.(check bool) "failed cleanup cannot report success" true
            (credentials.add ~host:"github.com" ~account:None ~token:"ghp_fixture"
             = Error Credentials.Durability_unknown);
          Alcotest.(check int) "retry only the original staging link"
            (if replace then 1 else 2) !attempts;
          if replace then
            Alcotest.(check string) "replacement untouched" "replacement"
              (In_channel.with_open_bin !staging In_channel.input_all)
          else
            Alcotest.(check int) "persistent failure leaves the second link visible" 2
              (Unix.stat !staging).st_nlink))
    [ false; true ];
  with_runtime ~credential:false (fun h ->
      let fail () = raise (Unix.Unix_error (Unix.EIO, "fixture", "")) in
      let read = Runtime.token ~tokens_dir:h.tokens in
      let attempts = ref 0 in
      let unlink_stage path =
        incr attempts;
        if !attempts = 1 then fail () else Unix.unlink path
      in
      let credentials = Credentials.make ~unlink_stage
          ~tokens_dir:h.tokens ~read ~now:h.backend.now ~identity:h.backend.identity
          (fun _ ~token:_ -> Ok (200, {|{"id":1}|})) in
      let host = "github.com" in
      Alcotest.(check bool) "failed cleanup after publication is reported" true
        (credentials.add ~host ~account:None ~token:"ghp_fixture" = Error Credentials.Durability_unknown);
      Alcotest.(check int) "retry cleanup exactly once" 2 !attempts;
      Alcotest.(check int) "published target has no staging link" 1
        (Unix.stat (Filename.concat h.tokens host)).st_nlink;
      Alcotest.(check bool) "published credential is readable after cleanup" true
        (read ~account:None host = Ok "ghp_fixture");
      let path = Filename.concat h.tokens "settings.json" in
      let sync_dir fd =
        Alcotest.(check bool) "settings are visible before directory sync" true (Sys.file_exists path);
        Alcotest.(check int) "sync parent" (Unix.stat h.tokens).st_ino (Unix.fstat fd).st_ino;
        fail ()
      in
      let settings = Forge_watch_settings.make_with_sync_dir ~path ~sync_dir in
      let published = ref None in
      let on_saved value = published := Some value in
      Alcotest.(check bool) "failed directory sync is reported" true
        (Forge_watch_settings.set_policy ~on_saved settings ~account:{host; alias = None}
           ~automatic:true = Error `Durability_unknown);
      Alcotest.(check (option bool)) "listing reflects the visible policy" (Some true) !published;
      Alcotest.(check bool) "readback agrees" true (Forge_watch_settings.any_automatic settings))

let settings_size_limit () =
  with_runtime ~credential:false (fun h ->
      let path = Filename.concat h.tokens "settings.json" in
      let settings = Forge_watch_settings.make ~path in
      let host = "github.com" in
      let account = { Forge_watch_settings.host; alias = None } in
      let row i = Printf.sprintf {|{"id":"%080d","host":"github.com","account":null}|} i in
      let projects = String.concat "," (List.init 2096 row) in
      let initial = Printf.sprintf {|{"schema":1,"defaults":[],"policies":[],"projects":[%s]}|} projects in
      Out_channel.with_open_bin path (fun out -> Out_channel.output_string out initial);
      Unix.chmod path 0o600;
      (* Fill the last bytes with one project, then try to add a policy. *)
      let project_id = String.make 46 'p' in
      let selection = Forge_watch_settings.Explicit account in
      ok (Forge_watch_settings.set_project settings ~project_id ~host selection);
      let saved = In_channel.with_open_bin path In_channel.input_all in
      Alcotest.(check int) "exactly at the reader limit" 262144 (String.length saved);
      let on_saved _ = Alcotest.fail "oversized policy published" in
      Alcotest.(check bool) "oversized update rejected" true
        (Forge_watch_settings.set_policy ~on_saved settings ~account ~automatic:true = Error `Unavailable);
      Alcotest.(check bool) "previous file unchanged" true
        (saved = In_channel.with_open_bin path In_channel.input_all);
      Alcotest.(check bool) "previous project still readable" true
        (Forge_watch_settings.project settings ~project_id ~host = Some selection))

let owner_configuration_settings () =
  with_runtime ~credential:false (fun h ->
      let work = Filename.concat h.tokens "@work" in
      private_directory work;
      private_write (Filename.concat work "github.com") "ghp_work";
      private_write (Filename.concat h.tokens "github.com") "ghp_default";
      let projects = function
        | `Assoc [("op", `String "project_read"); ("version", `Int 1); ("project_id", `String "P-42")] ->
            project_response "project_read" [
              ("project", `Assoc [ ("id", `String "P-42");
                ("repository", `Assoc [ ("url", `String "https://github.com/acme/demo") ]) ]) ]
        | `Assoc [("op", `String "project_list"); ("version", `Int 1)] ->
            project_response "project_list" [ ("complete", `Bool true); ("total", `Int 1);
              ("projects", `List [ `Assoc [ ("id", `String "P-42"); ("title", `String fixture_project_title) ] ]) ]
        | _ -> Host_request.Refused "unsupported fixture request"
      in
      let backend = { h.backend with identity = { h.backend.identity with host = projects } } in
      let address = serve_backend ~env:h.env ~sw:h.sw h.config backend in
      let h = { h with address } in
      Alcotest.(check int) "owner configuration is listed" 200 (fst (configuration_get h));
      let put path json = forge_post h path (J.to_string json) in
      let set_default alias = put "/api/forge-watch/accounts/default"
          (`Assoc [ ("host", `String "github.com"); ("account", alias) ]) in
      Alcotest.(check int) "named account can be host default" 200
        (fst (set_default (`String "work")));
      Alcotest.(check int) "policy can be changed per alias" 200
        (fst (put "/api/forge-watch/accounts/policy" (`Assoc [
          ("host", `String "github.com"); ("account", `String "work"); ("automatic", `Bool true) ])));
      Alcotest.(check bool) "new requests use the named account policy" true
        (Forge_watch_route.auto_follow h.backend
           ~account:(Some (Option.get (Mesh_forge_watch_api.account "work"))) "github.com");
      Alcotest.(check int) "project selects a same-host account" 200
        (fst (put "/api/forge-watch/projects/account" (`Assoc [
          ("project_id", `String "P-42"); ("host", `String "github.com");
          ("selection", `Assoc [ ("mode", `String "account"); ("account", `Null) ]) ])));
      Alcotest.(check int) "project override remains explicit after default change" 200
        (fst (set_default `Null));
      Alcotest.(check int) "cross-host project selection is refused" 409
        (fst (put "/api/forge-watch/projects/account" (`Assoc [
          ("project_id", `String "P-42"); ("host", `String "gitlab.com");
          ("selection", `Assoc [ ("mode", `String "inherit") ]) ])));
      let _, body = configuration_get h in
      let projects = J.from_string body |> U.member "projects" |> U.to_list in
      Alcotest.(check string) "long multibyte title is valid native text" fixture_project_title
        (U.to_string (U.member "title" (List.hd projects)));
      let selection = List.hd projects |> U.member "selection" in
      Alcotest.(check bool) "explicit implicit-account override survives the default change" true
        (U.member "mode" selection = `String "account" && U.member "account" selection = `Null))

let configured_registration () =
  with_runtime ~auto_approve:Runtime.Every_host (fun h ->
      List.iter (fun alias ->
          let dir = Filename.concat h.tokens ("@" ^ alias) in
          private_directory dir;
          private_write (Filename.concat dir "github.com") "fixture") [ "work"; "audit" ];
      let detail_revision = ref (String.make 64 'b') in
      let duplicate = ref false and omit_sessions = ref false in
      let project_details id sessions omitted =
        project_response ~revision:!detail_revision "project_read" [
          ("project", `Assoc ([ ("id", `String id);
            ("repository", `Assoc [ ("url", `String "https://github.com/team/repo.git") ]) ] @ sessions));
          ("omitted_fields", `List omitted) ] in
      let host request = match request with
        | `Assoc [("op", `String "project_read"); ("version", `Int 1); ("project_id", `String "P-42")] ->
            project_details "P-42" [
              ("sessions", `List [ `Assoc [ ("name", `String "agent"); ("created", `Int 1);
                ("machine_id", `String "fixture-machine") ] ]) ] []
        | `Assoc [("op", `String "project_read"); ("version", `Int 1); ("project_id", `String "P-43")] when !duplicate ->
            if !omit_sessions then project_details "P-43" [] [`String "sessions"]
            else project_details "P-43" [ ("sessions", `List []) ] []
        | `Assoc [("op", `String "project_list"); ("version", `Int 1)] ->
            let rows = `Assoc [ ("id", `String "P-42"); ("title", `String fixture_project_title) ]
              :: (if !duplicate then [ `Assoc [ ("id", `String "P-43"); ("title", `String "Other") ] ] else []) in
            project_response "project_list" [ ("complete", `Bool true); ("total", `Int (List.length rows));
              ("projects", `List rows) ]
        | request -> h.backend.identity.host request in
      let backend = { h.backend with identity = { h.backend.identity with host } } in
      let address = serve_backend ~env:h.env ~sw:h.sw h.config backend in
      let agent = request ~sw:h.sw ~net:(Eio.Stdenv.net h.env) ~clock:(Eio.Stdenv.clock h.env)
          address (Some ("MeshSession " ^ issue h.master ~nonce:old_nonce)) in
      let h = { h with address; backend; agent } in
      let account alias = { Forge_watch_settings.host = "github.com"; alias = Some alias } in
      let settings = backend.settings and store = backend.store in
      let set_default alias = ok (Forge_watch_settings.set_default settings ~host:"github.com" ~account:(Some (account alias))) in
      let set_project selection = ok (Forge_watch_settings.set_project settings ~project_id:"P-42" ~host:"github.com" selection) in
      let pending_account id =
        let grant = Option.get (ok (Store.awaiting store ~id)) in
        let _, alias = Option.get (Forge_watch_provider.selection grant.request) in
        Option.map Mesh_forge_watch_api.account_name alias in
      let ask url = pending_id (agent (register_fields url)) in
      let pr n = Printf.sprintf "https://github.com/team/repo/pull/%d" n in
      let _, body = configuration_get h in
      let rows = J.from_string body |> U.member "accounts" |> U.to_list in
      let row alias = List.find (fun row -> U.member "account" row = alias) rows in
      Alcotest.(check bool) "legacy auto-approve applies to implicit only" true
        (U.member "automaticWatch" (row `Null) = `Bool true &&
         U.member "automaticWatch" (row (`String "work")) = `Bool false);
      set_default "audit";
      let first = ask (pr 17) in
      Alcotest.(check (option string)) "inherit selects the configured account" (Some "audit") (pending_account first);
      ok (Forge_watch_settings.set_policy settings ~account:(account "audit") ~automatic:true);
      Alcotest.(check string) "enabling policy does not approve an earlier pending request" first (ask (pr 17));
      ok (Forge_watch_settings.set_policy settings ~account:(account "audit") ~automatic:false);
      set_project (Forge_watch_settings.Explicit (account "work"));
      detail_revision := String.make 64 'c';
      Alcotest.(check (pair int string)) "mixed project revisions fail closed" (409, "forge_unconfigured")
        (let answer = agent (register_fields (pr 18)) in (fst answer, error_code answer));
      detail_revision := String.make 64 'b';
      Alcotest.(check string) "pending omitted-account retry keeps identity" first (ask (pr 17));
      let second = ask (pr 18) in
      Alcotest.(check (option string)) "project override beats host default" (Some "work") (pending_account second);
      ignore (ok (Store.decide store ~id:second ~allow:true ~now:1.));
      let grant = Option.get (ok (Store.granted store ~recipient:(identity 1)
          ~binding:("@work:" ^ pr 18))) in
      ignore (ok (Store.revoke_grant store ~id:grant.grant_id ~now:2.));
      ok (Forge_watch_settings.set_policy settings ~account:(account "work") ~automatic:true);
      set_project Forge_watch_settings.Inherit;
      let third = ask (pr 18) in
      Alcotest.(check (option string)) "stopped omitted-account retry keeps stopped account" (Some "work") (pending_account third);
      let fourth = ask (pr 19) in
      Alcotest.(check (option string)) "clearing project override affects new requests" (Some "audit") (pending_account fourth);
      set_project (Forge_watch_settings.Explicit (account "work"));
      ok (Forge_watch_settings.set_policy settings ~account:(account "work") ~automatic:false);
      duplicate := true;
      omit_sessions := true;
      Alcotest.(check (pair int string)) "duplicate project with missing membership evidence fails closed"
        (409, "forge_unconfigured")
        (let answer = agent (register_fields (pr 20)) in (fst answer, error_code answer));
      omit_sessions := false;
      let fifth = ask (pr 20) in
      Alcotest.(check (option string)) "complete membership disambiguates the project"
        (Some "work") (pending_account fifth);
      duplicate := false;
      Unix.unlink (Filename.concat (Filename.concat h.tokens "@work") "github.com");
      Alcotest.(check (pair int string)) "missing override fails closed" (409, "forge_unconfigured")
        (let answer = agent (register_fields (pr 21)) in (fst answer, error_code answer)))

let add_forge_account () =
  let renew operation ~token =
    match operation, token with
    | Forge_watch_credentials.Github_user, "github_pat_new" ->
        Ok (200, {|{"id":91,"login":"new-user"}|})
    | Forge_watch_credentials.Github_user, "github_pat_other" ->
        Ok (200, {|{"id":92,"login":"other-user"}|})
    | _ -> Alcotest.fail "unexpected provider operation"
  in
  with_runtime ~credential:false ~renew (fun h ->
      let add account token = forge_post h "/api/forge-watch/accounts" (J.to_string (`Assoc [
          ("host", `String "github.com"); ("account", account); ("token", `String token) ])) in
      let code, body = add (`String "work") "github_pat_new" in
      Alcotest.(check int) "validated named account is stored" 200 code;
      Alcotest.(check bool) "response includes identity and revision only" true
        (let fields = J.from_string body |> U.to_assoc |> List.map fst |> List.sort String.compare in
         fields = [ "account"; "host"; "ok"; "revision" ]);
      let token_path = Filename.concat (Filename.concat h.tokens "@work") "github.com" in
      Alcotest.(check string) "token stays in the private named account store" "github_pat_new"
        (ok (Runtime.token ~tokens_dir:h.tokens ~account:(Some (Option.get (Mesh_forge_watch_api.account "work"))) "github.com"));
      Alcotest.(check int) "token file is private" 0o600 (Unix.stat token_path).st_perm;
      Alcotest.(check int) "alias cannot be rebound in place" 409
        (fst (add (`String "work") "github_pat_other"));
      Alcotest.(check int) "malformed alias rejected before provider lookup" 400
        (fst (add (`String "Work") "github_pat_other"));
      let policy = { Forge_watch_settings.host = "github.com"; alias = Some "work" } in
      ok (Forge_watch_settings.set_policy h.backend.settings ~account:policy ~automatic:false);
      Unix.unlink token_path;
      Alcotest.(check int) "an orphaned alias referenced by policy cannot be rebound" 409
        (fst (add (`String "work") "github_pat_other"));
      Alcotest.(check int) "a missing implicit account cannot be made default" 409
        (fst (forge_post h "/api/forge-watch/accounts/default"
          {|{"host":"github.com","account":null}|})))

let policy_commit_order () =
  with_runtime (fun h ->
      let account = { Forge_watch_settings.host = "github.com"; alias = None } in
      let settings = h.backend.settings in
      ok (Forge_watch_settings.set_policy settings ~account ~automatic:true);
      let committing, signal = Eio.Promise.create () in
      let now () =
        if not (Eio.Promise.is_resolved committing) then (
          Eio.Promise.resolve signal ();
          Eio.Fiber.yield ());
        h.backend.now ()
      in
      let backend = { h.backend with now } in
      let automatic () =
        List.length (List.filter (fun (g : Store.grant) -> g.automatic)
                       (ok (Store.grants backend.store))) in
      let at_edit = ref None in
      Eio.Fiber.both
        (fun () -> ignore (Forge_watch_route.register backend ~recipient:(identity 1)
                             ~account:None h.request))
        (fun () ->
          Eio.Promise.await committing;
          ok (Forge_watch_settings.set_policy settings ~account ~automatic:false);
          at_edit := Some (automatic ()));
      Alcotest.(check int) "one existing automatic grant" 1 (automatic ());
      Alcotest.(check (option int)) "no automatic grant commits after withdrawal"
        (Some (automatic ())) !at_edit;
      ignore (Forge_watch_route.register backend ~recipient:(identity 2) ~account:None h.request);
      Alcotest.(check int) "existing automatic grant retained" 1 (automatic ());
      Alcotest.(check bool) "later request awaits an owner decision" true
        (List.exists (fun (g : Store.grant) ->
             g.incarnation = identity 2 && g.state = `Pending && not g.automatic)
           (ok (Store.requests backend.store))))

let corrupt_policy () =
  with_runtime ~auto_approve:Runtime.Every_host (fun h ->
      let account = { Forge_watch_settings.host = "github.com"; alias = None } in
      ok (Forge_watch_settings.set_policy h.backend.settings ~account ~automatic:false);
      let first = pending_id (h.agent (register_fields h.request)) in
      private_write (Filename.concat (Filename.dirname h.tokens) "accounts.json") "{malformed";
      Alcotest.(check string) "corrupt policy cannot auto-approve a pinned pending watch" first
        (pending_id (h.agent (register_fields h.request))))

let orphaned_grant () =
  with_runtime (fun h ->
      ignore (pending_id (h.agent (register_fields h.request)));
      Unix.unlink (Filename.concat h.tokens "github.com");
      Alcotest.(check int) "a missing token bound to an existing grant cannot be rebound" 409
        (fst (forge_post h "/api/forge-watch/accounts"
          {|{"host":"github.com","account":null,"token":"ghp_fixture_other"}|})))

let replace_gitlab_account () =
  let renew operation ~token =
    match operation, token with
    | Forge_watch_credentials.Gitlab_self, "fixture-gitlab-old" ->
        Ok (200, {|{"id":71,"user_id":42,"active":true,"scopes":["read_api"],"expires_at":"2027-01-20"}|})
    | Forge_watch_credentials.Gitlab_self, "fixture-gitlab-new" ->
        Ok (200, {|{"id":72,"user_id":42,"active":true,"scopes":["read_api"],"expires_at":"2027-06-20"}|})
    | Forge_watch_credentials.Gitlab_self, "fixture-gitlab-other" ->
        Ok (200, {|{"id":73,"user_id":43,"active":true,"scopes":["api"]}|})
    | Forge_watch_credentials.Gitlab_self, "fixture-gitlab-inactive" ->
        Ok (200, {|{"id":74,"user_id":42,"active":false,"scopes":["read_api"]}|})
    | Forge_watch_credentials.Gitlab_self, "fixture-gitlab-malformed" ->
        Ok (200, {|{"id":72,"active":true,"scopes":["read_api"]}|})
    | Forge_watch_credentials.Gitlab_self, "fixture-gitlab-api" ->
        Ok (200, {|{"id":75,"user_id":42,"active":true,"scopes":["api"]}|})
    | Forge_watch_credentials.Gitlab_self, "fixture-gitlab-rotate" ->
        Ok (200, {|{"id":76,"user_id":42,"active":true,"scopes":["read_api","self_rotate"]}|})
    | Forge_watch_credentials.Gitlab_self, "fixture-gitlab-unknown-scopes" ->
        Ok (200, {|{"id":77,"user_id":42,"active":true}|})
    | _ -> Alcotest.fail "unexpected GitLab request"
  in
  with_runtime ~credential:false ~renew (fun h ->
      let target = Filename.concat h.tokens "gitlab.com" in
      private_write target "fixture-gitlab-old";
      let replacement token =
        let row = List.find (fun row -> U.member "host" row = `String "gitlab.com") (credential_list h) in
        let fields = U.to_assoc row in
        forge_post h "/api/forge-watch/credentials/replace"
          (J.to_string (`Assoc (fields @ [ ("token", `String token) ])))
      in
      Alcotest.(check int) "manual replacement validates same active principal" 200
        (fst (replacement "fixture-gitlab-new"));
      Alcotest.(check string) "manual replacement updates the selected token" "fixture-gitlab-new"
        (ok (Runtime.token ~tokens_dir:h.tokens ~account:None "gitlab.com"));
      Alcotest.(check int) "different GitLab principal is rejected" 422
        (fst (replacement "fixture-gitlab-other"));
      Alcotest.(check int) "inactive GitLab token is rejected" 422
        (fst (replacement "fixture-gitlab-inactive"));
      Alcotest.(check int) "missing user identity is rejected" 422
        (fst (replacement "fixture-gitlab-malformed"));
      List.iter (fun old ->
          private_write target old;
          credential_error "eligible token must use the rotation operation" 409 "gitlab_rotation_required"
            (replacement "fixture-gitlab-new");
          Alcotest.(check string) "eligible credential remains unchanged" old
            (ok (Runtime.token ~tokens_dir:h.tokens ~account:None "gitlab.com")))
        ["fixture-gitlab-api"; "fixture-gitlab-rotate"];
      private_write target "fixture-gitlab-unknown-scopes";
      credential_error "uncertain scopes cannot be manually replaced" 422 "gitlab_identity_unverified"
        (replacement "fixture-gitlab-new");
      private_write target "fixture-gitlab-old";
      let marker = Filename.concat h.tokens ".gitlab.com.renewal" in
      private_write marker "fixture-recovery";
      credential_error "unfinished rotation blocks manual replacement" 503 "gitlab_recovery_required"
        (replacement "fixture-gitlab-new");
      Alcotest.(check string) "the recovery marker is preserved" "fixture-recovery"
        (In_channel.with_open_bin marker In_channel.input_all);
      Alcotest.(check string) "the old credential is preserved" "fixture-gitlab-old"
        (ok (Runtime.token ~tokens_dir:h.tokens ~account:None "gitlab.com")))

let expiry_sync_retry () =
  let module Expiry = Forge_watch_expiry in
  with_runtime ~credential:false (fun h ->
      let path = Filename.concat h.tokens "receipts.json" in
      let failing = ref true and calls = ref 0 in
      let sync_dir fd =
        incr calls;
        Alcotest.(check int) "receipt parent" (Unix.stat h.tokens).st_ino (Unix.fstat fd).st_ino;
        if !failing then raise (Unix.Unix_error (Unix.EIO, "fixture", ""))
        else Unix.fsync fd
      in
      let store = Expiry.make_with_sync_dir ~path ~sync_dir in
      let account = { Expiry.host = "gitlab.com"; alias = None } and expiry_date = "2027-01-20" in
      let check_retry mark =
        failing := true;
        let before = !calls in
        Alcotest.(check bool) "failed sync is reported" true (mark () = Error `Unavailable);
        let inode = (Unix.stat path).st_ino in
        Alcotest.(check bool) "unchanged receipt still needs sync" true (mark () = Error `Unavailable);
        failing := false;
        ok (mark ());
        Alcotest.(check int) "retry syncs unchanged receipt" (before + 3) !calls;
        Alcotest.(check int) "unchanged retry avoids replacement" inode (Unix.stat path).st_ino
      in
      check_retry (fun () -> Expiry.mark_recipient store ~account ~expiry_date Seven_days (String.make 64 'a'));
      check_retry (fun () -> Expiry.mark_sent store ~account ~expiry_date Seven_days))

let expiry_reminder_delivery () =
  let provider = ref {|{"id":71,"user_id":42,"active":true,"scopes":["read_api","fixture-gitlab-reminder"],"expires_at":"2027-01-20"}|} in
  let metadata_reads = ref 0 in
  let renew operation ~token:_ =
    match operation with
    | Forge_watch_credentials.Gitlab_self ->
        incr metadata_reads;
        Eio.Fiber.yield ();
        Ok (200, !provider)
    | _ -> Alcotest.fail "rotation must not be used for a read-only token"
  in
  with_runtime ~credential:false ~renew (fun h ->
      private_write (Filename.concat h.tokens "gitlab.com") "fixture-gitlab-reminder";
      let identity = { h.backend.identity with blocking = (fun f -> Eio_unix.run_in_systhread f) } in
      let credentials = Forge_watch_credentials.make ~tokens_dir:h.tokens
          ~read:(Runtime.token ~tokens_dir:h.tokens) ~now:h.backend.now ~identity renew in
      let syncs = ref 0 in
      let sync_dir fd =
        incr syncs;
        (* The recipient is durable. Publishing the threshold fails twice. *)
        if !syncs = 2 || !syncs = 3 then raise (Unix.Unix_error (Unix.EIO, "fixture", ""))
        else Unix.fsync fd
      in
      let expiry = Forge_watch_expiry.make_with_sync_dir
          ~path:(Filename.concat h.tokens "reminder-receipts.json") ~sync_dir in
      let backend = { h.backend with now = (fun () -> 1_799_798_400.); credentials; expiry } in
      let item = List.hd (credentials.list ()) in
      let metadata = Option.get (credentials.inspect_gitlab ~account:item.account ~revision:item.revision) in
      Alcotest.(check (list string)) "untrusted scope names are never returned" ["read_api"] metadata.scopes;
      provider := {|{"error":"unavailable"}|};
      Alcotest.(check bool) "malformed 200 metadata is unavailable" true
        (credentials.inspect_gitlab ~account:item.account ~revision:item.revision = None);
      provider := {|{"active":true,"scopes":["read_api"],"expires_at":"2027-01-20"}|};
      let delivered = ref [] in
      let device = String.make 64 'a' in
      let send ~already_sent ~on_sent message =
        if not (List.mem device already_sent) then delivered := message :: !delivered;
        on_sent device in
      let before = !metadata_reads in
      Runtime.expiry_once ~can_notify:(fun () -> false) backend send;
      Alcotest.(check int) "without a push recipient no metadata request is made" before !metadata_reads;
      Runtime.expiry_once backend send;
      Alcotest.(check int) "recipient and threshold published" 2 !syncs;
      Runtime.expiry_once backend send;
      Alcotest.(check int) "next scan retries directory sync" 3 !syncs;
      Runtime.expiry_once ~can_notify:(fun () -> false) backend send;
      Alcotest.(check int) "pending sync completes without another recipient" 4 !syncs;
      Runtime.expiry_once backend send;
      Alcotest.(check int) "durable receipt needs no more retries" 4 !syncs;
      Alcotest.(check int) "one reminder per account/expiry/threshold" 1 (List.length !delivered);
      Alcotest.(check string) "first due threshold is seven days" "7d"
        (List.hd !delivered |> U.member "threshold" |> U.to_string);
      Alcotest.(check string) "the reminder has no session routing id" ""
        (List.hd !delivered |> U.member "id" |> U.to_string);
      Alcotest.(check bool) "reminder is persisted after successful push" true
        (Forge_watch_expiry.warnings backend.expiry ~now:1_799_798_400.
           ~account:{ Forge_watch_expiry.host = "gitlab.com"; alias = None }
           ~expiry_date:"2027-01-20" = []);
      Alcotest.(check bool) "the due warning remains visible after a delivery" true
        (Option.is_some (Forge_watch_expiry.due ~now:1_799_798_400. ~expiry_date:"2027-01-20")))

let () =
  if Array.length Sys.argv = 4 && Sys.argv.(1) = "--probe-renewal-lock" then (
    let fd = Unix.openfile Sys.argv.(2) [Unix.O_RDWR] 0 in
    let state =
      try Unix.lockf fd Unix.F_TLOCK 0; "free" with
      | Unix.Unix_error ((Unix.EAGAIN | Unix.EACCES), _, _) -> "held"
    in
    Unix.close fd;
    exit (if state = Sys.argv.(3) then 0 else 1));
  let binary = Sys.argv.(1) and web = Sys.argv.(2) in
  let argv =
    Array.append
      [| Sys.argv.(0) |]
      (Array.sub Sys.argv 3 (Array.length Sys.argv - 3))
  in
  Alcotest.run ~argv "Forge watch route"
    [
      ( "actions",
        [
          Alcotest.test_case "production session Info, approval and revocation" `Quick
            (production_session_info web);
          Alcotest.test_case "production initializes missing tokens/ privately" `Quick
            (production_disabled web);
          Alcotest.test_case "request, decision, refusal, approval, revocation" `Quick
            approval_contract;
          Alcotest.test_case "failed baseline at approval is retried" `Quick baseline_retry;
          Alcotest.test_case "pending caps and auto-approve" `Quick caps_and_auto_approve;
          Alcotest.test_case "dead incarnations and the session list" `Quick dead_incarnation;
          Alcotest.test_case "unsafe credential sends nothing" `Quick unsafe_credential;
          Alcotest.test_case "empty tokens directory" `Quick empty_tokens;
          Alcotest.test_case
            "storage limit remains visible without stranding notices" `Quick
            reports_storage_limit;
        ] );
      ( "credentials",
        [
          Alcotest.test_case "canonical binding and host file name" `Quick canonical_binding;
          Alcotest.test_case "private credential and directory rules" `Quick credential_files;
          Alcotest.test_case "auto-approve setting" `Quick auto_approve_setting;
          Alcotest.test_case "renewal methods, destinations and headers" `Quick renewal_requests;
          Alcotest.test_case "owner-only GitHub replacement" `Quick renew_github;
          Alcotest.test_case "GitLab rotation and recovery" `Quick renew_gitlab;
          Alcotest.test_case "GitLab rejects shared tokens across the default and named accounts"
            `Quick gitlab_tokens_are_independently_renewable;
          Alcotest.test_case "account directory sync retry" `Quick account_directory_sync_retry;
          Alcotest.test_case "publication failures" `Quick publication_failures;
          Alcotest.test_case "settings size limit" `Quick settings_size_limit;
          Alcotest.test_case "host defaults, account policy and project account" `Quick
            owner_configuration_settings;
          Alcotest.test_case "configured accounts are used and pinned to omitted requests" `Quick
            configured_registration;
          Alcotest.test_case "account creation and immutable alias" `Quick add_forge_account;
          Alcotest.test_case "policy edits and registrations are serialized" `Quick policy_commit_order;
          Alcotest.test_case "corrupt policy fails closed" `Quick corrupt_policy;
          Alcotest.test_case "orphaned watch account cannot be rebound" `Quick orphaned_grant;
          Alcotest.test_case "credential lock cleanup survives cancellation" `Quick cancelled_credential_lock;
          Alcotest.test_case "GitLab manual replacement preserves principal" `Quick replace_gitlab_account;
          Alcotest.test_case "expiry receipt retries directory sync" `Quick expiry_sync_retry;
          Alcotest.test_case "GitLab expiry reminder pushes once" `Quick expiry_reminder_delivery;
          Alcotest.test_case "GitLab reserves data before rotating and checks marker cleanup"
            `Quick gitlab_reservation_and_cleanup;
          Alcotest.test_case "durability failures leave visible replacements and a recovery marker"
            `Quick renewal_durability_unknown;
        ] );
      ( "poll scheduling",
        [ Alcotest.test_case "bounded deadline-ordered sweep" `Quick poll_schedule;
          Alcotest.test_case "tied watches rotate across quota resets" `Quick poll_quota_ties;
          Alcotest.test_case "quota-constrained host order" `Quick poll_host_order ] );
      ( "transport",
        [
          Alcotest.test_case "standalone target scopes" `Quick scoped_standalone;
          Alcotest.test_case "configured resource and page scope" `Quick
            scoped_transport;
          Alcotest.test_case "GitHub workflows use only the authorized PR head" `Quick
            scoped_workflows;
          Alcotest.test_case "GitLab reader through resource scope" `Quick
            gitlab_provider;
        ] );
      ( "MCP",
        [
          Alcotest.test_case "GitHub standalone issue and workflow reach MCP inbox" `Quick (standalone_watches binary Github);
          Alcotest.test_case "GitLab standalone issue and pipeline reach MCP inbox" `Quick (standalone_watches binary Gitlab);
          Alcotest.test_case "GitHub watch survives lost and restored session" `Quick (restored_watch binary Github);
          Alcotest.test_case "GitLab watch survives lost and restored session" `Quick (restored_watch binary Gitlab);
          Alcotest.test_case "GitHub watch lifecycle with real MCP" `Quick
            (mcp_forge_watch binary Github);
          Alcotest.test_case "GitLab watch lifecycle with real MCP" `Quick
            (mcp_forge_watch binary Gitlab);
          Alcotest.test_case "GitHub unregister keeps the other session watching" `Quick (unregister_watch binary Github);
          Alcotest.test_case "GitLab unregister keeps the other session watching" `Quick (unregister_watch binary Gitlab);
          Alcotest.test_case "GitHub changes reach the MCP inbox" `Quick (change_notices binary Github);
          Alcotest.test_case "GitLab changes reach the MCP inbox despite timeout" `Quick
            (change_notices binary Gitlab);
          Alcotest.test_case "two named GitHub accounts with real MCP" `Quick (named_accounts binary Github);
          Alcotest.test_case "two named GitLab accounts with real MCP" `Quick (named_accounts binary Gitlab);
        ] );
    ]
