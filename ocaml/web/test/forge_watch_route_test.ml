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
  let next, first = Runtime.poll_batches ~cursor:0 items in
  Alcotest.(check int) "next sweep advances by one bounded batch" 16 next;
  Alcotest.(check (list (list int))) "sweep chunks are bounded and ordered"
    [ List.init 16 Fun.id; List.init 16 (fun i -> i + 16); [ 32; 33; 34; 35; 36; 37; 38; 39 ] ]
    first;
  let next, second = Runtime.poll_batches ~cursor:next items in
  Alcotest.(check int) "cursor advances on the round-robin ring" 32 next;
  Alcotest.(check int) "the first bounded batch rotates" 16
    (List.hd (List.hd second));
  Alcotest.(check bool) "every batch stays bounded" true
    (List.for_all (fun batch -> List.length batch <= Runtime.poll_batch_size) second)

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
          let header = Eio.Buf_read.take 5 buf in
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
      ~native:[ info; Forge_watch_route.route backend ]
      config
    |> ok_string
  in
  serve_http ~sw ~net ~clock auth

let route_contract () =
  with_front
  @@
  fun ~dir
    ~raw_master
    ~master
    ~config
    ~env
    ~sw
    ~listing
    ~backend_identity:identity_backend
  ->
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  let recipient = identity 1 in
  let authorized nonce = Some ("MeshSession " ^ issue master ~nonce) in
  let first = authorized old_nonce and replacement = authorized new_nonce in
  let store = Store.open_store (Filename.concat dir "watch.sqlite3") |> ok in
  Eio.Switch.on_release sw (fun () -> Store.close store);
  let reads = ref 0 in
  let allow_notice = ref false in
  let revoke_first = ref false in
  let state = ref [] in
  let receipts = ref [] in
  let hooks =
    {
      Watch.blocking = (fun f -> f ());
      authorize =
        (fun ~recipient:r ~binding ->
          (match G4_routes.mail_live !listing with
            | Ok live ->
                List.exists
                  (fun item ->
                    Option.fold ~none:false ~some:(Identity.equal r)
                      (G4_routes.identity_json item))
                  live
            | Error () -> false)
          && Identity.equal r recipient && binding = "approved:17");
      read =
        (fun ~recipient:_ ~binding:_ ->
          incr reads;
          Ok { Watch.events = !state; display_title = None });
      deliver =
        (fun sub delivery ->
          if ok (Store.accept_notice store sub.watch delivery) then (
            receipts := delivery.id :: !receipts;
            Watch.Accepted)
          else Watch.Not_delivered);
      receipt = (fun _ _ -> Watch.Unknown);
    }
  in
  (match
     Forge_watch_runtime.start ~sw ~net ~clock ~conf_dir:dir
       ~identity:identity_backend ~wake:None
       (Filename.concat dir "missing")
   with
  | Error _ -> ()
  | Ok _ -> Alcotest.fail "activation without a config should fail closed");
  let backend : Forge_watch_route.backend =
    {
      identity = identity_backend;
      store;
      hooks;
      wake = None;
      notice_consent =
        (fun ~recipient:_ ~binding ->
          Some (!allow_notice && (binding <> "approved:17" || not !revoke_first)));
      available = (fun r -> Identity.equal r recipient);
      session_info = (fun _ _ -> []);
    }
  in
  let addr = serve_backend ~env ~sw config backend in
  let send = request ~sw ~net ~clock addr in
  let status code name (actual, _) = Alcotest.(check int) name code actual in
  let json (code, body) =
    Alcotest.(check int) "HTTP success" 200 code;
    J.from_string body
  in
  let register =
    [ ("op", `String "register"); ("request", `String "approved:17") ]
  in
  let status_fields = [ ("op", `String "status") ] in
  let available auth =
    send auth status_fields |> json |> U.member "available" |> U.to_bool
  in
  let inbox auth =
    send auth [ ("op", `String "inbox") ]
    |> json |> U.member "messages" |> U.to_list
  in
  status 401 "requires a session token" (send None status_fields);
  status 401 "startup master credential is not a session token"
    (send (Some ("Bearer " ^ raw_master)) status_fields);
  Alcotest.(check bool)
    "feature is visible to the authorized incarnation" true (available first);
  status 403 "unconfigured binding refused"
    (send first [ ("op", `String "register"); ("request", `String "other:18") ]);
  status 400 "recipient override refused"
    (send first (("recipient", `String "agent") :: register));
  Alcotest.(check int) "denials never read from the forge" 0 !reads;
  status 200 "incarnation registers" (send first register);
  let sub =
    match ok (Store.subscriptions store) with
    | [ sub ] -> sub
    | _ -> Alcotest.fail "expected watch"
  in
  state := [ { Store.key = "comment:1"; text = "New comment" } ];
  ok (Watch.poll hooks store sub);
  Alcotest.(check int)
    "pending consent hides the message" 0
    (List.length (inbox first));
  allow_notice := true;
  status 200 "authorized registration can apply consent" (send first register);
  ok (Watch.poll hooks store sub);
  let delivery_id =
    match inbox first with
    | [ message ] ->
        Alcotest.(check string)
          "notice body" "New comment"
          (U.member "text" message |> U.to_string);
        U.member "delivery_id" message |> U.to_string
    | _ -> Alcotest.fail "expected one approved, deduplicated message"
  in
  Alcotest.(check (list string))
    "transport receipt is committed once" [ delivery_id ] !receipts;
  let ack = [ ("op", `String "ack"); ("delivery_id", `String delivery_id) ] in
  status 200 "recipient can acknowledge" (send first ack);
  ok (Watch.poll hooks store sub);
  Alcotest.(check int)
    "a later poll does not restore an acknowledged notice" 0
    (List.length (inbox first));
  state := !state @ [ { Store.key = "state:2"; text = "Merged" } ];
  ok (Watch.poll hooks store sub);
  let live_delivery =
    match inbox first with
    | [ message ] -> U.member "delivery_id" message |> U.to_string
    | _ -> Alcotest.fail "expected one unread notice before replacement"
  in
  let commit watch events =
    ok (Store.observe store watch events);
    List.iter
      (fun delivery ->
        ignore (ok (Store.claim store watch delivery));
        ignore (ok (Store.accept_notice store watch delivery)))
      (ok (Store.pending store watch))
  in
  commit sub.watch
    (List.init 64 (fun n ->
         { Store.key = "old:" ^ string_of_int n; text = "Old watch" }));
  let second =
    ok (Store.register store ~recipient ~binding:"approved:18" ~baseline:[])
  in
  ok (Store.decide_notices store second ~allow:true);
  commit second [ { Store.key = "new:1"; text = "Still authorized" } ];
  revoke_first := true;
  let second_id =
    match inbox first with
    | [ message ] ->
        Alcotest.(check string)
          "revoked watch does not fill the page" "Still authorized"
          (U.member "text" message |> U.to_string);
        U.member "delivery_id" message |> U.to_string
    | _ -> Alcotest.fail "expected the second watch after revocation"
  in
  status 404 "previous receipt cannot be acknowledged after revocation"
    (send first
       [ ("op", `String "ack"); ("delivery_id", `String live_delivery) ]);
  status 200 "an authorized watch can still be acknowledged"
    (send first [ ("op", `String "ack"); ("delivery_id", `String second_id) ]);
  listing := listed ~created:2 ~nonce:new_nonce;
  status 401 "the previous session token is stale" (send first status_fields);
  Alcotest.(check bool)
    "same name does not enable the replacement incarnation" false
    (available replacement);
  status 403 "replacement cannot register" (send replacement register);
  Alcotest.(check int)
    "replacement cannot read the notice" 0
    (List.length (inbox replacement));
  status 404 "replacement cannot acknowledge the unread notice"
    (send replacement
       [ ("op", `String "ack"); ("delivery_id", `String live_delivery) ]);
  Alcotest.(check bool)
    "original notice is still stored" true
    (List.exists
       (fun d -> d.Store.id = live_delivery)
       (ok (Store.notices store ~recipient)))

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
    ~allowed:[ gitlab; gitlab ^ "/discussions" ^ page ]
    [
      get
        "https://gitlab.example/api/v4/projects/group/sub/repo/merge_requests/3";
      get
        "https://gitlab.example/api/v4/projects/group%2Fsub%2Fother/merge_requests/3";
      get
        "https://gitlab.example/api/v4/projects/group%2Fsub%2Frepo/merge_requests/4";
    ]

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
    else Alcotest.failf "unexpected local fixture request %s" url
  in
  let execute = Forge_watch_runtime.scoped_execute ~request transport in
  let poll =
    match
      Forge_watch_runtime.entry
        (`Assoc
           [
             ("allow_notices", `Bool true);
             ("recipient", Identity.to_json (identity 1));
             ("request", `String request);
             ("token_file", `String "/fixture");
           ])
    with
    | Ok entry -> entry.poll
    | Error () -> Alcotest.fail "expected enabled GitLab provider"
  in
  let notice =
    match poll ~token:"fixture" execute with
    | Ok (_, [ event ]) -> event
    | _ -> Alcotest.fail "expected one notice from GitLab"
  in
  Alcotest.(check string)
    "typed GitLab reader decoded the note" "mr-note:7" notice.Store.key;
  Alcotest.(check (list string))
    "typed reader sent only intended encoded requests"
    [ api; api ^ "/discussions" ^ page; api ^ "/resource_state_events" ^ page ]
    (List.rev !calls)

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
      read = (fun ~recipient:_ ~binding:_ -> Ok { Watch.events; display_title = None });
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
          ^ ": storage limit reached; no new events recorded";
        ]
        !logs;
      Alcotest.(check (list string))
        "earlier accepted event is delivered while the poll fails"
        [ "previous" ]
        (List.map
           (fun d -> d.Store.event.key)
           (Store.notices store ~recipient |> ok));
      Alcotest.(check int)
        "overflowing poll left no pending events" 0
        (List.length (Store.pending store watch |> ok))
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
  let read ~meth ~url ~headers:_ ~body:_ =
    called := url :: !called;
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
      else Alcotest.failf "unexpected local connector request %s" url
    in
    Result.map J.to_string data
  in
  (request, request ^ label, comments ^ page 2, called, read)

let owner_info ~sw ~env ~master address =
  let cookie =
    Mesh_server_auth.Master_token.cookie_value master
      (Option.get (Mesh_generation.parse "0"))
  in
  http ~sw ~net:(Eio.Stdenv.net env) ~clock:(Eio.Stdenv.clock env) address
    (Printf.sprintf
       "GET /api/session-info?session=agent&created=1 HTTP/1.1\r\n\
        Host: localhost\r\nCookie: mesh_auth=%s\r\nConnection: close\r\n\r\n" cookie)

let production_session_info binary () =
  with_front @@ fun ~dir ~raw_master:_ ~master ~config:_ ~env ~sw ~listing
    ~backend_identity:_ ->
  let static = Filename.concat dir "static" in
  Unix.mkdir static 0o700;
  (* A self-contained installation with no subscribed agent hooks. *)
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
                          ("sources", `List (List.map source Launch_agent.Agent.all))]));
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
  let path = Filename.concat dir "grants.json" in
  let set_bindings bindings =
    (* The absent credential makes every background poll stop before transport. *)
    let grant binding = `Assoc [
      ("request", `String binding); ("recipient", Identity.to_json owner);
      ("allow_notices", `Bool false);
      ("token_file", `String (Filename.concat dir "absent-token")) ] in
    private_write path (J.to_string (`List (List.map grant bindings)))
  in
  set_bindings [binding; second];
  let store_path = Filename.concat dir "forge-watch/watch.sqlite3" in
  let register binding =
    let store = ok (Store.open_store store_path) in
    Fun.protect ~finally:(fun () -> Store.close store) (fun () ->
      Store.id (ok (Store.register store ~recipient:owner ~binding ~baseline:[])))
  in
  let watch = register binding in
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  let address = Eio.Switch.run (fun sw ->
    Eio.Net.listening_addr (Eio.Net.listen ~sw ~backlog:1 net
      (`Tcp (Eio.Net.Ipaddr.V4.loopback, 0)))) in
  let port = match address with `Tcp (_, p) -> p | `Unix _ -> assert false in
  let manager = Eio.Stdenv.process_mgr env in
  let output, child_output = Eio.Process.pipe ~sw manager in
  let child = Eio.Process.spawn ~sw manager ~stdout:child_output ~stderr:child_output
    ~env:[| "HOME=" ^ dir; "PATH=/usr/bin:/bin"; "MESH_HOST=127.0.0.1";
            Printf.sprintf "MESH_PORT=%d" port; "MESH_CONF_DIR=" ^ dir;
            "MESH_RUNTIME_DIR=" ^ dir; "MESH_FORGE_WATCH_CONFIG=" ^ path |]
    [binary; static] in
  Eio.Flow.close child_output;
  Fun.protect ~finally:(fun () ->
    Eio.Process.signal child Sys.sigterm;
    ignore (Eio.Process.await child)) (fun () ->
    (* A publisher returns no data while the store is busy. Wait until the
       actual startup poll reports its outcome before asserting the idle view. *)
    let expected = "mesh-web: forge watch " ^ watch ^ ": unable to complete forge read" in
    let logs = Eio.Buf_read.of_flow ~max_size:8192 output in
    Eio.Time.with_timeout_exn clock 10. (fun () ->
      let rec wait () =
        let line = Eio.Buf_read.line logs in
        if line <> expected then (prerr_endline line; wait ())
      in
      wait ());
    let status, body = owner_info ~sw ~env ~master address in
    Alcotest.(check int) "installed web binary admits the owner request" 200 status;
    let row = `Assoc [("label", `String "group/sub/repo #3"); ("url", `String binding)] in
    Alcotest.(check bool) "production activates the configured provider for a legacy watch"
      true (J.from_string body = `Assoc [("rows", `List [row])]);
    List.iter (fun notice ->
      set_notice (Some notice);
      let status, body = owner_info ~sw ~env ~master address in
      Alcotest.(check int) "generic owner route remains readable" 200 status;
      Alcotest.(check bool) "same name/stamp/agent loses the forge read permission"
        true (J.from_string body = `Assoc [("rows", `List [])]))
      ["opencode-unreadable"; "opencode-unsupported"];
    set_notice None;
    let _, body = owner_info ~sw ~env ~master address in
    Alcotest.(check bool) "the same watch returns when the agent is ready"
      true (J.from_string body = `Assoc [("rows", `List [row])]);
    ignore (register second);
    let extra = `Assoc [("label", `String "team/project #42"); ("url", `String second)] in
    let _, body = owner_info ~sw ~env ~master address in
    Alcotest.(check bool) "two active grants on different forges appear together" true
      (J.from_string body = `Assoc [("rows", `List [row; extra])]);
    set_bindings [second];
    let _, body = owner_info ~sw ~env ~master address in
    Alcotest.(check bool) "removing one grant preserves the unrelated watch" true
      (J.from_string body = `Assoc [("rows", `List [extra])]);
    set_bindings [];
    let status, body = owner_info ~sw ~env ~master address in
    Alcotest.(check int) "generic route remains installed" 200 status;
    Alcotest.(check bool) "revocation removes the row on the next read" true
      (J.from_string body = `Assoc [("rows", `List [])]))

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
  let grant = Filename.concat dir "forge.json" in
  let token_file = Filename.concat dir "forge-token" in
  private_write token_file "fixture";
  let phase = ref Baseline in
  let request, comment_link, final_page, calls, execute =
    downstream_fixture forge ~phase ~withdraw:(fun () ->
        private_write grant "[]")
  in
  let set_grant ?(credential = token_file) ?(allow_notices = true) () =
    let value =
      `List
        [
          `Assoc
            [
              ("request", `String request);
              ("token_file", `String credential);
              ("allow_notices", `Bool allow_notices);
              ("recipient", Identity.to_json (identity 1));
            ];
        ]
    in
    private_write grant (J.to_string value)
  in
  set_grant ();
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
  let with_server f =
    Eio.Switch.run @@ fun sw ->
    let backend, poll_once =
      Forge_watch_runtime.prepare ~sw ~clock:(Eio.Stdenv.clock env)
        ~conf_dir:dir ~identity:measured_identity ~wake:None ~execute grant
      |> ok_string
    in
    let address = serve_backend ~env ~sw config backend in
    f backend poll_once address
  in
  let client address f =
    with_mcp binary ~env address (issue master ~nonce:old_nonce) f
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
  let row title =
    ((match forge with Github -> "team/repo #17" | Gitlab -> "group/sub/repo #3"),
     request, title)
  in
  let check_info message address expected =
    let before = !calls in
    let status, body = owner_info ~sw ~env ~master address in
    Alcotest.(check int) "owner route status" 200 status;
    let json_row (label, url, tooltip) =
      `Assoc ([("label", `String label); ("url", `String url)]
        @ Option.to_list (Option.map (fun s -> ("tooltip", `String s)) tooltip))
    in
    Alcotest.(check bool) message true
      (J.from_string body = `Assoc [("rows", `List (List.map json_row expected))]);
    Alcotest.(check (list string)) "owner route never contacts forge" before !calls
  in
  let watch =
    with_server (fun _ poll address ->
        check_info "a configured grant is not an active watch" address [];
        client address (fun rpc ->
            Alcotest.(check bool)
              "the public binary discovers watch" true (discover_watch rpc);
            let watch = register rpc in
            check_info "authorized baseline" address [row (Some "Initial title")];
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
            after_read := (fun () -> private_write grant "[]");
            check_info "grant revoked after prepare" address [];
            set_grant ~allow_notices:false ();
            check_info "display permission is independent of notice approval" address [row (Some "Initial title")];
            set_grant ();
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
            poll ();
            check_info "incomplete poll retained previous title" address [row (Some "Initial title")];
            check_messages "failed second page delivers nothing" [] rpc;
            phase := New_events;
            poll ();
            poll ();
            check_info "updated title" address [row (Some "Reviewed <change>")];
            check_messages "both later events exactly once" later rpc;
            watch))
  in
  with_server (fun backend poll address ->
      client address (fun rpc ->
          check_info "title persists across restart" address [row (Some "Reviewed <change>")];
          check_messages "after restart, unread receipts return once" later rpc;
          poll ();
          check_messages "poll after restart does not duplicate receipts" later
            rpc;
          List.iter
            (fun m ->
              let id = U.member "delivery_id" m in
              ignore (watch_call rpc "ack" [ ("delivery_id", id) ]))
            (inbox rpc);
          check_messages "public ack hides both notices" [] rpc;
          phase := Withdrawn;
          calls := [];
          poll ();
          (match !calls with
          | last :: _ ->
              Alcotest.(check string)
                "revocation stopped further API requests" final_page last
          | [] -> Alcotest.fail "poll did not reach revocation fixture");
          let sub =
            match ok (Store.subscriptions backend.Forge_watch_route.store) with
            | [ sub ] -> sub
            | _ -> Alcotest.fail "expected one watch"
          in
          Alcotest.(check int)
            "revoked page committed no events" 0
            (List.length (ok (Store.pending backend.store sub.watch)));
          Alcotest.(check int)
            "revoked page committed no deliveries" 0
            (List.length
               (ok (Store.notices backend.store ~recipient:sub.recipient)));
          check_info "withdrawn grant hides a still-active stored watch" address [];
          check_messages "current grant cannot expose old content" [] rpc);
      client address (fun rpc ->
          Alcotest.(check bool)
            "a newly launched MCP no longer advertises watch" false
            (discover_watch rpc));
      set_grant ();
      phase := New_events;
      client address (fun rpc ->
          Alcotest.(check string)
            "same watch survives a restart and does not reset" watch
            (register rpc);
          poll ();
          check_messages "old acknowledged notices stay hidden" [] rpc);
      set_grant ~credential:(token_file ^ "-rotated") ();
      check_info "replacing a configured credential withdraws the running grant" address []);
  with_server (fun _ _ address ->
      check_info "newly enabled grant cannot display previous grant title"
        address [row None])

let () =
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
          Alcotest.test_case "production session Info activation and withdrawal" `Quick
            (production_session_info web);
          Alcotest.test_case "native HTTP admission, polling and consent" `Quick
            route_contract;
          Alcotest.test_case
            "storage limit remains visible without stranding notices" `Quick
            reports_storage_limit;
        ] );
      ( "poll scheduling",
        [ Alcotest.test_case "bounded rotating sweep" `Quick poll_schedule ] );
      ( "transport",
        [
          Alcotest.test_case "configured resource and page scope" `Quick
            scoped_transport;
          Alcotest.test_case "GitLab reader through resource scope" `Quick
            gitlab_provider;
        ] );
      ( "MCP",
        [
          Alcotest.test_case "GitHub watch lifecycle with real MCP" `Quick
            (mcp_forge_watch binary Github);
          Alcotest.test_case "GitLab watch lifecycle with real MCP" `Quick
            (mcp_forge_watch binary Gitlab);
        ] );
    ]
