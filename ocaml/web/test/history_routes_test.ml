(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* History_routes: the routes it binds, and what the differential test of
   tests/web-front-history-differential.test.ts cannot reach (a DELETE of a
   conversation that runs in a session: the test server knows no session). *)

let history ?(opencode = Mesh_history_index.no_opencode) home =
  let e =
    {
      (Mesh_history_index.env_of_process ()) with
      Mesh_history_index.home;
      claude = Filename.concat home ".claude";
      codex = Filename.concat home ".codex";
      cache_file = Filename.concat home "history.json";
      conf_dir = home;
      getenv = (fun _ -> None);
    }
  in
  Front_history.create
    {
      Front_history.env = e;
      opencode;
      oc_texts = (fun ~kind:_ ~sid:_ ~after:_ ~upto:_ -> None);
      codex_titles = (fun ~db:_ -> Error ());
      database = None;
    }

let routes home h =
  History_routes.routes
    {
      History_routes.history = h;
      registry = Filename.concat home "conversation-names.json";
      live_where = (fun _ _ -> None);
      accounts = History_accounts.none;
      search = (fun _ -> Ok []);
      blocking = (fun f -> f ());
    }

let ids () =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let home = Filename.temp_dir "history-routes" "" in
  let h = history home in
  Front_history.start ~sw ~clock:(Eio.Stdenv.clock env) h;
  Alcotest.(check (list string))
    "the four History routes"
    [
      "GET /api/history";
      "GET /api/history/search";
      "GET /api/history/{agent}/{sid}";
      "DELETE /api/history/{agent}/{sid}";
    ]
    (List.map Route_handler.id (routes home h));
  Front_history.shutdown h

let gated_store after_release =
  let reading, announce_read = Eio.Promise.create () in
  let lock = Mutex.create () and released = Condition.create () in
  let ready = ref false in
  let release () =
    Mutex.protect lock (fun () ->
        ready := true;
        Condition.signal released)
  in
  let opencode =
    {
      Mesh_history_index.no_opencode with
      oc_sync =
        (fun ~now:_ ~known:_ ~broken:_ ~seen ~put ~rand:_ ->
          ignore (Eio.Promise.try_resolve announce_read () : bool);
          Mutex.protect lock (fun () ->
              while not !ready do
                Condition.wait released lock
              done);
          after_release ~seen ~put);
    }
  in
  (opencode, reading, release)

let observed_clock () =
  let waiting, announce_wait = Eio.Promise.create () in
  let elapsed, elapse = Eio.Promise.create () in
  let module Probe_clock = struct
    type t = unit
    type time = float

    let now () = 0.

    let sleep_until () deadline =
      ignore (Eio.Promise.try_resolve announce_wait deadline : bool);
      Eio.Promise.await elapsed
  end in
  ( Eio.Resource.T ((), Eio.Time.Pi.clock (module Probe_clock)),
    waiting,
    fun () -> Eio.Promise.resolve elapse () )

let detail_waits_for_scan () =
  let open Mesh_history_state in
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let home = Filename.temp_dir "history-detail" "" in
  let sid_text = "0a1b2c3d-1111-2222-3333-444455556666" in
  let sid = Option.get (Front_history.Sid.of_string sid_text) in
  let state = new_state Agent.Opencode in
  state.id <- Some sid_text;
  state.cwd <- home;
  state.n_user <- 1;
  let entry =
    {
      stamp = Stamp.Num 1.;
      size = 0;
      offset = 0;
      s = state;
      inc = Hashes [];
      epoch = Epoch.fresh (fun () -> 1);
      ino = None;
      fp = None;
      g = 0;
    }
  in
  let opencode, _, release_scan =
    gated_store (fun ~seen ~put ->
        let key = "opencode:" ^ sid_text in
        Hashtbl.replace seen key ();
        put key entry;
        true)
  in
  let clock, waiting, _ = observed_clock () in
  let answered, announce_answer = Eio.Promise.create () in
  let h = history ~opencode home in
  Front_history.start ~sw ~clock h;
  Fun.protect
    ~finally:(fun () ->
      release_scan ();
      Front_history.shutdown h)
    (fun () ->
      let detail, () =
        Eio.Fiber.pair
          (fun () ->
            let detail =
              History_routes.detail_or_refusal h Agent.Opencode sid
            in
            Eio.Promise.resolve announce_answer ();
            detail)
          (fun () ->
            let wait =
              Eio.Time.with_timeout_exn (Eio.Stdenv.clock env) 5. (fun () ->
                  Eio.Fiber.first
                    (fun () -> Some (Eio.Promise.await waiting))
                    (fun () ->
                      Eio.Promise.await answered;
                      None))
            in
            match wait with
            | None ->
                Alcotest.fail "detail answered before waiting for the scan"
            | Some deadline ->
                Alcotest.(check (float 0.)) "wait budget" 10. deadline;
                release_scan ())
      in
      match detail with
      | Ok fields ->
          Alcotest.(check bool)
            "the new detail is returned" true
            (List.assoc_opt "id" fields = Some (`String sid_text))
      | Error reply -> Alcotest.failf "detail returned %d" reply.Json_api.status)

let listing_during_scan () =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let home = Filename.temp_dir "history-listing" "" in
  let token = String.make 40 'x' in
  Out_channel.with_open_bin (Filename.concat home "token") (fun file ->
      output_string file token);
  let config =
    match
      Front_env.read ~getenv:(function
        | "MESH_RUNTIME_DIR" | "MESH_CONF_DIR" -> Some home
        | _ -> None)
    with
    | Ok config -> config
    | Error error -> Alcotest.fail (Front_env.error_message error)
  in
  let static =
    match Static_policy.root home with
    | Ok root -> root
    | Error error -> Alcotest.fail error
  in
  let net = Eio.Stdenv.net env in
  let clock = Eio.Stdenv.clock env in
  let history_clock, waiting, elapse = observed_clock () in
  let opencode, reading, release_scan =
    gated_store (fun ~seen:_ ~put:_ -> false)
  in
  let h = history ~opencode home in
  let auth =
    match
      Front_auth.create ~net ~clock ~static ~native:(routes home h) config
    with
    | Ok auth -> auth
    | Error error -> Alcotest.fail error
  in
  let socket =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:4 net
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
              | _ -> Alcotest.fail "History listing was not bound")));
  Front_history.start ~sw ~clock:history_clock h;
  let scan = Front_history.scan h in
  Fun.protect
    ~finally:(fun () ->
      release_scan ();
      Front_history.shutdown h)
    (fun () ->
      Eio.Time.with_timeout_exn clock 10. @@ fun () ->
      Eio.Promise.await reading;
      let flow = Eio.Net.connect ~sw net (Eio.Net.listening_addr socket) in
      Fun.protect ~finally:(fun () -> Eio.Flow.close flow) @@ fun () ->
      Eio.Flow.copy_string
        (Printf.sprintf
           "GET /api/history HTTP/1.1\r\n\
            Host: localhost\r\n\
            Authorization: Bearer %s\r\n\
            Connection: close\r\n\
            \r\n"
           token)
        flow;
      let deadline = Eio.Promise.await waiting in
      Alcotest.(check (float 0.)) "listing wait budget" 2. deadline;
      elapse ();
      let buf = Eio.Buf_read.of_flow ~max_size:65536 flow in
      let status = Eio.Buf_read.line buf in
      let rec skip_headers () =
        if Eio.Buf_read.line buf <> "" then skip_headers ()
      in
      skip_headers ();
      Alcotest.(check string) "HTTP status" "HTTP/1.1 200 OK" status;
      let body = Yojson.Safe.from_string (Eio.Buf_read.take_all buf) in
      Alcotest.(check bool)
        "indexing" true
        Yojson.Safe.Util.(body |> member "indexing" |> to_bool);
      Alcotest.(check int)
        "listing entries" 0
        Yojson.Safe.Util.(body |> member "sessions" |> to_list |> List.length);
      Alcotest.(check bool)
        "the scan is still running" false
        (Front_history.scan_done scan))

let live () =
  let check host expected =
    let r =
      History_routes.live_refusal Mesh_history_state.Agent.Claude
        { History_routes.host }
    in
    Alcotest.(check int) "409" 409 r.Json_api.status;
    Alcotest.(check string) "text" expected r.Json_api.body;
    Alcotest.(check string)
      "plain text" "text/plain; charset=utf-8" r.Json_api.content_type
  in
  check None "claude is still running in the mesh: stop it first";
  check (Some "") "claude is still running in the mesh: stop it first";
  check (Some "laptop:pts/3")
    "claude is still running in laptop:pts/3: stop it first"

(* vectors of hashlib.sha256(json.dumps(e, sort_keys=True, ensure_ascii=False,
   separators=(",", ":")).encode()).hexdigest()[:16] *)
let names_gen () =
  Alcotest.(check string)
    "empty" "4f53cda18c2baa0c"
    (History_routes.names_gen (`List []));
  Alcotest.(check string)
    "an entry" "88db3dd86ad9b3f0"
    (History_routes.names_gen
       (Yojson.Safe.from_string
          {|[{"name":"cx","created":2,"seen":5.5,"label":"Codex ünï","aliases":["cx","é"],"agent":"codex","sid":"x","closed_at":null}]|}))

let merge () =
  Alcotest.(check (list string))
    "{**a, **b}" [ "x=1"; "y=b"; "z=b" ]
    (List.map
       (fun (k, v) -> k ^ "=" ^ match v with `String s -> s | _ -> "1")
       (History_routes.merge
          [ ("x", `Int 1); ("y", `String "a") ]
          [ ("y", `String "b"); ("z", `String "b") ]))

let () =
  Alcotest.run "history_routes"
    [
      ( "routes",
        [
          Alcotest.test_case "ids" `Quick ids;
          Alcotest.test_case "detail waits for the current scan" `Quick
            detail_waits_for_scan;
          Alcotest.test_case "listing returns during a slow store scan" `Quick
            listing_during_scan;
          Alcotest.test_case "a live conversation" `Quick live;
          Alcotest.test_case "names_gen" `Quick names_gen;
          Alcotest.test_case "merge" `Quick merge;
        ] );
    ]
