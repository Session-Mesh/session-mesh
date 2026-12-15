(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_session_state
module Y = Yojson.Safe
module E = Hook_event

let load name = Y.from_file (Filename.concat "vectors" name)
let member k = function `Assoc l -> ( try List.assoc k l with Not_found -> `Null) | _ -> `Null
let list = function `List l -> l | _ -> failwith "list expected"
let str = function `String s -> s | _ -> failwith "string expected"
let num = function `Int n -> float_of_int n | `Float f -> f | `Intlit s -> float_of_string s | _ -> failwith "number expected"
let opt_num = function `Null -> None | j -> Some (num j)
let int = function `Int n -> n | _ -> failwith "int expected"

let rec json_equal (a : Y.t) (b : Y.t) =
  let number = function `Int n -> Some (float_of_int n) | `Float f -> Some f | `Intlit s -> float_of_string_opt s | _ -> None in
  match (number a, number b) with
  | Some x, Some y -> x = y || (Float.is_nan x && Float.is_nan y)
  | _ -> (
      match (a, b) with
      | `Assoc x, `Assoc y ->
          List.length x = List.length y
          && List.for_all (fun (k, v) -> match List.assoc_opt k y with Some w -> json_equal v w | None -> false) x
      | `List x, `List y -> List.length x = List.length y && List.for_all2 json_equal x y
      | _ -> a = b)

let check_json what e a =
  if not (json_equal e a) then
    Alcotest.failf "%s differs from Python:@.expected %s@.actual   %s" what (Y.to_string e) (Y.to_string a)

let of_hex h = String.init (String.length h / 2) (fun i -> Char.chr (int_of_string ("0x" ^ String.sub h (2 * i) 2)))

(* ------------------------------------------------------------- py_json *)

let test_py_json () =
  let v = load "py-json.json" in
  List.iter2
    (fun c e ->
      let value = member "value" c in
      let chk what expected actual = Alcotest.(check string) (what ^ " " ^ Y.to_string value) (str expected) actual in
      chk "ascii" (member "ascii" e) (Py_json.dumps value);
      chk "plain" (member "plain" e) (Py_json.dumps ~ensure_ascii:false value);
      chk "sorted" (member "sorted" e) (Py_json.dumps ~sort_keys:true value);
      chk "compact" (member "compact" e) (Py_json.dumps ~ensure_ascii:false ~compact:true value))
    (list (member "cases" (member "input" v)))
    (list (member "result" v))

(* ---------------------------------------------------------- hook events *)

let event_json (e : E.t) =
  `Assoc
    [ ("type", `String (E.kind_to_string e.kind)); ("at", `Float e.at); ("received", `Float e.received);
      ("received_steady", `Float e.received_steady);
      ("id", match e.id with Some s -> `String s | None -> `Null);
      ("detail", match e.detail with Some l -> `Assoc l | None -> `Null) ]

let outcome_json = function
  | Ok j -> `Assoc [ ("ok", j) ]
  | Error e -> `Assoc [ ("status", `Int (E.status e)); ("text", `String (E.message e)) ]

let same_outcome what expected actual =
  match (member "status" expected, member "status" actual) with
  | `Int 413, `Int 413 -> ()
  | _ -> check_json what expected actual

let test_hook_event () =
  let v = load "hook-event.json" in
  let input = member "input" v and result = member "result" v in
  List.iter2
    (fun body expected ->
      let text = match body with `String s -> s | h -> of_hex (str (member "hex" h)) in
      same_outcome ("body " ^ String.escaped text) expected (outcome_json (E.decode_body text)))
    (list (member "bodies" input)) (list (member "bodies" result));
  let now = num (member "now" input) and steady = num (member "steady" input) in
  List.iter2
    (fun body expected ->
      let actual = outcome_json (Result.map event_json (E.of_body ~now ~steady body)) in
      same_outcome ("record " ^ Y.to_string body) expected actual)
    (list (member "records" input)) (list (member "records" result))

(* ---------------------------------------------------------- event state *)

module S = Event_state

let test_event_state () =
  let v = load "event-state.json" in
  List.iter2
    (fun ops expected ->
      let st = S.create () in
      List.iter2
        (fun op expected ->
          let kind = str (member "op" op) in
          let inc =
            match member "inc" op with
            | `List [ `String name; `String nonce ] -> Some (S.Incarnation.make ~name ~nonce)
            | _ -> None
          in
          let inc () = Option.get inc in
          let wall = num (member "wall" op) and mono = num (member "mono" op) in
          let event () = E.of_body ~now:wall ~steady:mono (member "body" op) in
          let actual : Y.t =
            match kind with
            | "token" -> `Bool (S.take_token st (inc ()) ~mono)
            | "dup" -> `Bool (S.duplicate st (inc ()) (match member "id" op with `String s -> Some s | _ -> None))
            | "foreign" -> (
                match event () with
                | Error _ -> `String "invalid"
                | Ok e -> (
                    let agent = match member "agent" op with `String s -> Some s | _ -> None in
                    match S.foreign st (inc ()) e ~agent with Some r -> `String (S.foreign_reason r) | None -> `Null))
            | "apply" -> (
                match event () with
                | Error _ -> `String "invalid"
                | Ok e ->
                    let pi_process =
                      match member "pi" op with `List [ pid; started ] -> Some (int pid, num started) | _ -> None
                    in
                    `Bool (S.apply st (inc ()) e ~pi_process))
            | "current" -> (
                match S.current_type st (inc ()) with Some k -> `String (E.kind_to_string k) | None -> `Null)
            | "idle" -> ( match S.idle_since st (inc ()) ~wall ~mono with Some f -> `Float f | None -> `Null)
            | "idle_gen" -> ( match S.idle_generation st (inc ()) ~wall ~mono with Some g -> `Int g | None -> `Null)
            | "still" ->
                `Bool (S.still_idle st ~name:(str (member "name" op)) (match member "generation" op with `Int g -> Some g | _ -> None))
            | "report" -> S.report st
            | "expose" ->
                `List
                  (S.expose ~prune:(member "prune" op = `Bool true) st ~mesh:(list (member "mesh" op))
                     ~raw:(list (member "raw" op)))
            | k -> Alcotest.failf "op %s" k
          in
          check_json (kind ^ " " ^ Y.to_string op) expected actual)
        ops (list expected))
    (List.map list (list (member "scenarios" (member "input" v))))
    (list (member "result" v))

(* ------------------------------------------------------ reported state *)

let test_reported () =
  let v = load "reported-state.json" in
  let input = member "input" v and result = member "result" v in
  List.iter2
    (fun raw expected ->
      let actual = Reported_state.agy_quiet_seconds (match raw with `String s -> Some s | _ -> None) in
      if actual <> num expected then Alcotest.failf "quiet %s: expected %g, got %g" (Y.to_string raw) (num expected) actual)
    (list (member "quiet" input)) (list (member "quiet" result));
  List.iter2
    (fun case expected ->
      let now = num (member "now" case) and agy_quiet = num (member "quiet" case) in
      let first = Reported_state.apply_reported_state ~now ~agy_quiet (list (member "mesh" case)) in
      check_json ("state " ^ Y.to_string case) (member "state" expected) (`List first);
      check_json ("copilot " ^ Y.to_string case) (member "both" expected) (`List (Reported_state.apply_copilot_hooks first)))
    (list (member "meshes" input)) (list (member "meshes" result))

let test_agy_quiet_boundary () =
  let state ~now ~received ~activity hook =
    let entry =
      `Assoc
        [ ("agent", `Assoc [ ("type", `String "agy") ]);
          ("hook", `Assoc [ ("type", `String hook); ("received", `Float received) ]);
          ("activity", `Float activity) ]
    in
    match Reported_state.apply_reported_state ~now ~agy_quiet:4. [ entry ] with
    | [ result ] -> str (member "status" (member "agent" result))
    | _ -> Alcotest.fail "one entry expected"
  in
  List.iter
    (fun (source, received, activity) ->
      List.iter
        (fun (now, expected) ->
          Alcotest.(check string)
            (Printf.sprintf "%s: silence %.1f seconds" source (now -. 100.)) expected
            (state ~now ~received ~activity "working"))
        [ (103.5, "busy"); (104., "waiting"); (104.5, "waiting") ])
    [ ("latest hook", 100., 99.); ("latest terminal output", 99., 100.) ];
  Alcotest.(check string) "a new report restarts the silence" "busy"
    (state ~now:104.5 ~received:104. ~activity:100. "working");
  Alcotest.(check string) "a completed turn stays idle after silence" "idle"
    (state ~now:110. ~received:100. ~activity:99. "done")

(* ------------------------------------------------------- sessions state *)

module T = Sessions_state

let test_sessions () =
  let v = load "sessions-state.json" in
  List.iter2
    (fun scenario expected ->
      let st = T.create ~now:(num (member "wall" scenario)) ~instance:"instance-token" in
      List.iter2
        (fun op expected ->
          let wall = num (member "wall" op) and mono = num (member "mono" op) in
          let kind = str (member "op" op) in
          let top_of j = match j with `Assoc l -> l | _ -> [] in
          let actual : Y.t =
            match kind with
            | "publish" ->
                T.publish st ~now:wall (list (member "rows" op)) (top_of (member "top" op));
                `Null
            | "answer" ->
                `String
                  (T.answer st ~since:(match member "since" op with `Int n -> Some n | `Float f -> Some (int_of_float f) | _ -> None)
                     ~now:wall ~mono ~client_version:"cv" ~restore_guard:"exact-v1")
            | "live" -> `List (T.live st (list (member "rows" op)))
            | "members" ->
                let org = member "org" op in
                let folders = member "folders" op in
                let build new_ =
                  ( List.map
                      (fun s ->
                        let name = str (member "name" s) in
                        let base =
                          [ ("id", `String name); ("name", `String name); ("kind", `String "mesh");
                            ("created", member "created" s); ("pid", member "pid" s); ("cwd", member "cwd" s);
                            ("cmd", `String ""); ("attached", member "attached" s); ("activity", member "activity" s);
                            ("pty_capabilities", `List []); ("known_agent", `Null); ("notice", `Null);
                            ("agent", `Null); ("ready", `Bool false) ]
                        in
                        `Assoc (base @ match member name org with `Assoc l -> l | _ -> []))
                      new_,
                    [ ("external", `List []); ("folders", folders); ("home", `String "/srv/user");
                      ("restorable", `List []); ("management", `Assoc [ ("state", `String "pending") ]);
                      ("ptyhost", `Bool true);
                      ( "opens",
                        `Assoc
                          [ ( "opens",
                              `List
                                (List.map (fun n -> `String n)
                                   (List.sort_uniq compare (List.map (fun s -> str (member "name" s)) (list (member "raw" op))))) ) ] ) ] )
                in
                T.members st ~now:wall
                  { T.raw = list (member "raw" op); listed = member "listed" op = `Bool true; order = num (member "order" op) }
                  ~build;
                `Assoc
                  [ ("host", `String (T.host_to_string (T.host st))); ("read_done", `Float (T.read_done st));
                    ("names", `List (List.map (fun n -> `String n) (T.row_names st))) ]
            | "begin" ->
                T.begin_read st ~key:(str (member "key" op)) ~mono:(num (member "mono" op));
                `Null
            | "end" ->
                T.end_read st ~key:(str (member "key" op));
                `Null
            | "extras" ->
                let e = member "extras" op in
                let g k = match e with `Assoc l -> List.assoc_opt k l | _ -> None in
                T.set_extras st ?update:(g "update") ?session_requests:(g "sessionRequests")
                  ?agent_mail_consent:(g "agentMailConsent")
                  ?forge_watch_requests:(g "forgeWatchRequests") ?forge_watch:(g "forgeWatch") ();
                `Null
            | "round_host" ->
                T.round_host st ~listed:(member "listed" op = `Bool true)
                  ~identity:(match member "identity" op with `String s -> Some s | _ -> None);
                `String (T.host_to_string (T.host st))
            | "round_publish" ->
                let unconfirmed =
                  List.map (function `List [ `String n; c ] -> (n, num c) | _ -> failwith "unconfirmed") (list (member "unconfirmed" op))
                in
                T.round_publish st ~now:wall ~rows:(list (member "rows" op)) ~top:(top_of (member "top" op)) ~unconfirmed;
                `Null
            | "silent" -> `Bool (T.silent st ~mono)
            | "wait" ->
                `Bool
                  (T.answered ~finished:(int (member "finished" op)) ~ticket:(int (member "started" op) + 1)
                     ~read_done:(num (member "read_done" op))
                     ~host:(if member "host" op = `String "silent" then T.Host_silent else T.Host_ok)
                     ~start:(num (member "start" op)) ~mono ~seconds:(num (member "seconds" op))
                     ~wait_complete:(member "wait_complete" op = `Bool true))
            | k -> Alcotest.failf "op %s" k
          in
          check_json (kind ^ " " ^ Y.to_string op) expected actual)
        (list (member "ops" scenario)) (list expected))
    (list (member "scenarios" (member "input" v)))
    (list (member "result" v))

(* Events of a sender that numbers them (detail.seq, the OpenCode plugin) are ordered by that number alone: an
   equal number is the same event again (or a late duplicate) and never replaces the one held, an older one is
   stale, a newer one wins whatever the dates say; without numbers the dates decide. *)
let test_numbered_events () =
  let applied sequence kinds =
    let st = S.create () in
    let inc = S.Incarnation.make ~name:"s" ~nonce:"n" in
    List.mapi
      (fun index (seq, kind) ->
        let detail = `Assoc (("source", `String "opencode") :: (match seq with Some n -> [ ("seq", `Int n) ] | None -> [])) in
        let body = `Assoc [ ("type", `String kind); ("at", `Float (100. +. float_of_int index)); ("detail", detail) ] in
        match E.of_body ~now:1000. ~steady:0. body with
        | Ok e -> S.apply st inc e ~pi_process:None
        | Error _ -> Alcotest.failf "invalid event %s" (Y.to_string body))
      (List.combine sequence kinds)
  in
  let check name expected actual = Alcotest.(check (list bool)) name expected actual in
  check "equal, done then working" [ true; false ] (applied [ Some 5; Some 5 ] [ "done"; "working" ]);
  check "equal, working then done" [ true; false ] (applied [ Some 5; Some 5 ] [ "working"; "done" ]);
  check "older is stale, newer wins" [ true; false; true ] (applied [ Some 5; Some 4; Some 6 ] [ "done"; "working"; "working" ]);
  check "without numbers the dates decide" [ true; true ] (applied [ None; None ] [ "done"; "working" ])

(* What a Copilot's hooks report wins over the conversation read from its arguments, after a /new and
   a /resume too, with the identity source copilot_hooks; a bare Copilot (no conversation in its
   arguments) takes it from the hooks; a reported conversation that is not a UUID is never taken. *)
let test_copilot_hooks_win_over_argv () =
  let argv_sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
  and fresh = "11111111-2222-4333-8444-555555555555"
  and resumed = "99999999-8888-4777-8666-555555555555" in
  let entry argv_session reported =
    let agent =
      [ ("type", `String "copilot"); ("status", `String "idle"); ("pid", `Int 4242); ("started", `Float 1000.) ]
      @
      match argv_session with
      | Some s -> [ ("session_id", `String s); ("identity_source", `String "argv_session") ]
      | None -> [ ("session_id", `Null); ("identity_source", `Null) ]
    in
    `Assoc
      [
        ("name", `String "a");
        ("agent", `Assoc agent);
        ( "hook",
          `Assoc
            [
              ("type", `String "done");
              ("at", `Float 1010.);
              ("received", `Float 1010.);
              ("detail", `Assoc [ ("source", `String "copilot"); ("session", `String reported) ]);
            ] );
      ]
  in
  let identity argv_session reported =
    match Reported_state.apply_copilot_hooks [ entry argv_session reported ] with
    | [ e ] ->
        let agent = member "agent" e in
        (Y.to_string (member "session_id" agent), Y.to_string (member "identity_source" agent))
    | _ -> Alcotest.fail "one entry expected"
  in
  let q s = "\"" ^ s ^ "\"" in
  let check name expected actual = Alcotest.(check (pair string string)) name expected actual in
  check "/new: the hook's conversation, not argv's" (q fresh, q "copilot_hooks") (identity (Some argv_sid) fresh);
  check "/resume: the conversation resumed" (q resumed, q "copilot_hooks") (identity (Some argv_sid) resumed);
  check "a bare Copilot takes it from the hooks" (q fresh, q "copilot_hooks") (identity None fresh);
  check "not a UUID: argv's stays" (q argv_sid, q "argv_session") (identity (Some argv_sid) "not-a-uuid-but-long-enough")

let test_scoped_row () =
  let module S = Mesh_session_state.Sessions_state in
  let t = S.create ~now:1. ~instance:"local" in
  let read () = S.scoped_row t ~interactive:false ~mono:2. ~name:"a" ~created:1. in
  let row name created label =
    `Assoc [ "kind", `String "mesh"; "name", `String name; "id", `String name;
             "created", `Float created; "label", `String label; "cwd", `String "private";
             "pty_capabilities", `List [`String "acknowledged_input_v2"; `String "other"];
             "ready", `Bool true; "rank", `Null ] in
  let publish rows = S.publish t ~now:2. rows [ "home", `String "private" ] in
  assert (read () = Error `Unavailable);
  publish [row "a" 1. "A"; row "b" 1. "B"];
  let fresh listed rows =
    S.scoped_row_of_listing ~listed ~rows ~interactive:false ~name:"a" ~created:1. in
  let a = row "a" 1. "A" in
  assert (fresh false [a] = Error `Unavailable);
  assert (fresh true [a; a] = Error `Out_of_scope);
  assert (fresh true [row "a" 2. "A"] = Error `Out_of_scope);
  assert (fresh true [row "b" 1. "B"; a] = read ());
  let result = Result.get_ok (read ()) in
  assert (Yojson.Safe.Util.member "label" result = `String "A");
  assert (Yojson.Safe.Util.member "cwd" result = `Null);
  assert (Yojson.Safe.Util.member "pty_capabilities" result = `Null);
  let live = Result.get_ok (S.scoped_row t ~interactive:true ~mono:2. ~name:"a" ~created:1.) in
  assert (Yojson.Safe.Util.member "pty_capabilities" live = `List [`String "acknowledged_input_v2"]);
  publish [row "a" 2. "A"];
  assert (read () = Error `Out_of_scope);
  publish [row "a" 1. (String.make 8192 'x')];
  assert (read () = Error `Too_large);
  publish [];
  assert (read () = Error `Out_of_scope)

(* A round's host read precedes discovery: a hook accepted while discovery
   runs must survive that older list, then appear on the next fresh listing. *)
let test_stale_listing_keeps_new_hook () =
  let module S = Event_state in
  let state = S.create () in
  let incarnation = S.Incarnation.make ~name:"hooked" ~nonce:"new" in
  let sid = "c0ffee00-1111-4222-8333-44445555a003" in
  let event =
    match E.of_body ~now:1000. ~steady:20.
      (`Assoc [ ("v", `Int 0); ("type", `String "working"); ("id", `String "w1");
                ("detail", `Assoc [ ("source", `String "gemini"); ("session", `String sid) ]) ]) with
    | Ok event -> event
    | Error _ -> Alcotest.fail "valid hook"
  in
  Alcotest.(check bool) "first event id" false (S.duplicate state incarnation event.id);
  Alcotest.(check bool) "accepted" true (S.apply state incarnation event ~pi_process:None);
  ignore (S.expose ~read_at:15. state ~mesh:[] ~raw:[]);
  ignore (S.expose ~read_at:20. state ~mesh:[] ~raw:[]);
  Alcotest.(check bool) "equal timestamp keeps event" true (S.current_type state incarnation = Some E.Working);
  Alcotest.(check bool) "stale read keeps event and dedup" true (S.duplicate state incarnation event.id);
  let raw nonce = [ `Assoc [ ("name", `String "hooked"); ("meta", `Assoc [ ("nonce", `String nonce) ]) ] ] in
  let mesh = [ `Assoc [ ("name", `String "hooked"); ("agent", `Assoc [ ("type", `String "gemini") ]) ] ] in
  let rows = S.expose ~read_at:25. ~prune:false state ~mesh ~raw:(raw "other") in
  check_json "another incarnation gets no hook" `Null (member "hook" (List.hd rows));
  let rows = S.expose ~read_at:25. state ~mesh ~raw:(raw "new")
    |> Reported_state.apply_reported_state ~now:1001. ~agy_quiet:30. in
  check_json "fresh listing recovers hook conversation" (`String sid)
    (member "session_id" (member "agent" (List.hd rows)));
  ignore (S.expose ~read_at:30. state ~mesh:[] ~raw:[]);
  Alcotest.(check bool) "later absence prunes event" true (S.current_type state incarnation = None);
  Alcotest.(check bool) "later absence prunes dedup" false (S.duplicate state incarnation event.id)

let () =
  Alcotest.run "session_state"
    [ ("scope", [ Alcotest.test_case "exact incarnation" `Quick test_scoped_row ]);
      ( "differential",
        [ Alcotest.test_case "py_json" `Quick test_py_json;
          Alcotest.test_case "hook events" `Quick test_hook_event;
          Alcotest.test_case "event state" `Quick test_event_state;
          Alcotest.test_case "reported state" `Quick test_reported;
          Alcotest.test_case "sessions state" `Quick test_sessions ] );
      ("event state", [ Alcotest.test_case "numbered events" `Quick test_numbered_events;
                        Alcotest.test_case "stale listing keeps newer hook" `Quick test_stale_listing_keeps_new_hook ]);
      ("reported state", [ Alcotest.test_case "agy quiet boundary" `Quick test_agy_quiet_boundary ]);
      ("copilot hooks", [ Alcotest.test_case "the hooks win over argv" `Quick test_copilot_hooks_win_over_argv ]) ]
