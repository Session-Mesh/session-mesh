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

let ids () =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let home = Filename.temp_dir "history-routes" "" in
  let h = history home in
  Front_history.start ~sw ~clock:(Eio.Stdenv.clock env) h;
  let routes =
    History_routes.routes
      {
        History_routes.history = h;
        registry = Filename.concat home "conversation-names.json";
        live_where = (fun _ _ -> None);
        accounts = History_accounts.none;
        search = (fun _ -> Ok []);
        blocking = (fun f -> f ());
      }
  in
  Alcotest.(check (list string))
    "the four History routes"
    [
      "GET /api/history";
      "GET /api/history/search";
      "GET /api/history/{agent}/{sid}";
      "DELETE /api/history/{agent}/{sid}";
    ]
    (List.map Route_handler.id routes);
  Front_history.shutdown h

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
  let lock = Mutex.create () and released = Condition.create () in
  let ready = ref false in
  let release_scan () =
    Mutex.protect lock (fun () ->
        ready := true;
        Condition.signal released)
  in
  let opencode =
    {
      Mesh_history_index.no_opencode with
      oc_sync =
        (fun ~now:_ ~known:_ ~broken:_ ~seen ~put ~rand:_ ->
          Mutex.protect lock (fun () ->
              while not !ready do
                Condition.wait released lock
              done);
          let key = "opencode:" ^ sid_text in
          Hashtbl.replace seen key ();
          put key entry;
          true);
    }
  in
  let waiting, announce_wait = Eio.Promise.create () in
  let answered, announce_answer = Eio.Promise.create () in
  let module Probe_clock = struct
    type t = unit
    type time = float

    let now () = 0.
    let sleep_until () deadline =
      Eio.Promise.resolve announce_wait deadline;
      Eio.Fiber.await_cancel ()
  end in
  let clock = Eio.Resource.T ((), Eio.Time.Pi.clock (module Probe_clock)) in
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
            let detail = History_routes.detail_or_refusal h Agent.Opencode sid in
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
            | None -> Alcotest.fail "detail answered before waiting for the scan"
            | Some deadline ->
                Alcotest.(check (float 0.)) "wait budget" 10. deadline;
                release_scan ())
      in
      match detail with
      | Ok fields ->
          Alcotest.(check bool) "the new detail is returned" true
            (List.assoc_opt "id" fields = Some (`String sid_text))
      | Error reply -> Alcotest.failf "detail returned %d" reply.Json_api.status)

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
  check (Some "laptop:pts/3") "claude is still running in laptop:pts/3: stop it first"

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
          Alcotest.test_case "detail waits for the current scan" `Quick detail_waits_for_scan;
          Alcotest.test_case "a live conversation" `Quick live;
          Alcotest.test_case "names_gen" `Quick names_gen;
          Alcotest.test_case "merge" `Quick merge;
        ] );
    ]
