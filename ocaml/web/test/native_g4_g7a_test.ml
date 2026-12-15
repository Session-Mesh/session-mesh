(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The G4 and G7a routes the front answers (written out here, not taken from
   the code that declares them), the ones of these groups that stay forwarded,
   and the pieces of an aiohttp request the handlers read. The responses
   themselves are checked against server.py's recorded answers by
   tests/web-front-g4-g7a.test.ts. *)

let unused _ = Alcotest.fail "a backend was called"

let g4 =
  let file = Filename.temp_file "agent-mail" ".json" in
  G4_routes.routes
    {
      G4_routes.host = unused;
      mail =
        Mesh_agent_mail.create
          {
            Mesh_agent_mail.file;
            now = (fun () -> 0.);
            token = Mesh_agent_mail.default_token;
            offers = (fun () -> None);
          };
      blocking = (fun f -> f ());
    }

let g7a =
  G7a_routes.routes
    {
      G7a_routes.same_origin = unused;
      update_notes = unused;
      update_image = unused;
      flow_read = unused;
    }

let cutover =
  [
    "GET /api/agent-mail/@self/peers";
    "GET /api/agent-mail/consent";
    "GET /api/agent-mail/messages";
    "GET /api/flow/events";
    "GET /api/update/notes";
    "GET /api/update/image";
  ]

(* G4 and G7a routes that stay with server.py: in-process state there. *)
let forwarded =
  [
    "GET /api/sessions";
    "POST /api/event";
    "GET /api/agent-mail/@self/pi-wakes";
    "POST /api/agent-mail/@self/pi-wake-ack";
    "GET /api/agent-mail/@self/inbox";
    "POST /api/agent-mail/@self/read";
    "POST /api/agent-mail/@self/send";
    "POST /api/agent-mail/@self/reply";
    "POST /api/agent-mail/@self/ack";
    "GET /api/agent-mail/overview";
    "POST /api/agent-mail/consent/{request_id}/decision";
    "POST /api/agent-mail/consent/revoke";
    "GET /api/push/key";
    "POST /api/push/subscribe";
    "POST /api/push/detail";
    "POST /api/push/unsubscribe";
    "POST /api/push/act";
  ]

let sort = List.sort compare

let dispositions () =
  match Front_auth.dispositions ~native:(g4 @ g7a) with
  | Ok d -> d
  | Error e -> Alcotest.fail e

let native_set () =
  let d = dispositions () in
  Alcotest.(check (list string))
    "native routes = the cutover list" (sort cutover)
    (sort
       (List.filter_map
          (fun (id, k) -> if k = Front_auth.Native_route then Some id else None)
          d));
  List.iter
    (fun id ->
      Alcotest.(check bool)
        (id ^ " stays forwarded") true
        (List.assoc id d = Front_auth.Forwarded))
    forwarded

let with_g1 () =
  (* the groups together still bind every registry route once *)
  let g1 =
    G1_routes.routes
      {
        G1_routes.work = (fun _ ~body:_ -> unused ());
        project_host = unused;
        artifacts = (fun ~body:_ ~disconnected:_ -> unused ());
        issues = (fun ~body:_ ~disconnected:_ -> unused ());
      }
  in
  match Front_auth.dispositions ~native:(g1 @ g4 @ g7a) with
  | Ok d ->
      Alcotest.(check int)
        "every registry route once"
        (List.length Route_registry.all)
        (List.length d)
  | Error e -> Alcotest.fail e

(* float() of Python, from its documentation and CPython's tests *)
let py_float () =
  let check text expected =
    let got = Py_request.py_float text in
    let same =
      match (got, expected) with
      | None, None -> true
      | Some a, Some b -> Float.equal a b || (Float.is_nan a && Float.is_nan b)
      | _ -> false
    in
    Alcotest.(check bool) (Printf.sprintf "float(%S)" text) true same
  in
  check "1700000001" (Some 1700000001.);
  check " 1.5 " (Some 1.5);
  check "\t-2e3\n" (Some (-2000.));
  check "1_000.5" (Some 1000.5);
  check "1e1_0" (Some 1e10);
  check ".5" (Some 0.5);
  check "5." (Some 5.);
  check "+inf" (Some Float.infinity);
  check "-Infinity" (Some Float.neg_infinity);
  check "nAn" (Some Float.nan);
  check "1__0" None;
  check "_1" None;
  check "1_" None;
  check "1_.5" None;
  check "" None;
  check "." None;
  check "e5" None;
  check "1e" None;
  check "0x10" None;
  check "1,5" None;
  check "infinit" None;
  check "1 2" None;
  check "١" None

let request target = Http.Request.make ~meth:`GET target

let query () =
  let keys target = Py_request.query_keys (Py_request.query (request target)) in
  Alcotest.(check (list string)) "no query" [] (keys "/x");
  Alcotest.(check (list string)) "empty" [] (keys "/x?");
  Alcotest.(check (list string)) "only separators" [] (keys "/x?&&");
  Alcotest.(check (list string)) "an empty key" [ "" ] (keys "/x?=");
  Alcotest.(check (list string))
    "repeated" [ "a"; "b"; "a" ] (keys "/x?a=1&&b&a=2");
  let q = Py_request.query (request "/x?url=a+b%2Bc%C3%A9%ff&url=2") in
  Alcotest.(check (option string))
    "first value, decoded" (Some "a b+c\xc3\xa9\xef\xbf\xbd")
    (Py_request.query_get q "url")

let mail_live () =
  let item name meta =
    `Assoc
      [
        ("name", `String name);
        ("pid", `Int 1);
        ("cwd", `String "/");
        ("created", `Float 1.5);
        ("activity", `Int 2);
        ("attached", `Int 0);
        ("meta", `Assoc meta);
      ]
  in
  (match
     G4_routes.mail_live
       (`List
          [
            item "a" [ ("agent", `String "claude") ];
            item "b"
              [ ("agent", `String "shell"); ("known_agent", `String "codex") ];
            item "c" [ ("agent", `String "pi"); ("known_agent", `String "") ];
            item "d" [ ("agent", `String "shell") ];
            item "e"
              [
                ("agent", `String "opencode");
                ("notice", `String "opencode-unreadable");
              ];
          ])
   with
  | Ok live ->
      Alcotest.(check (list string))
        "the agents with a mailbox"
        [ "a:claude"; "b:codex"; "c:pi" ]
        (List.map
           (fun i ->
             match i with
             | `Assoc [ ("id", `String n); _; ("agent", `String a) ] ->
                 n ^ ":" ^ a
             | _ -> "?")
           live)
  | Error () -> Alcotest.fail "a valid list");
  Alcotest.(check bool)
    "an item without attached" true
    (G4_routes.mail_live (`List [ `Assoc [ ("name", `String "a") ] ]) = Error ());
  Alcotest.(check bool)
    "not a list" true
    (G4_routes.mail_live (`Assoc []) = Error ());
  Alcotest.check_raises "an unhashable agent"
    (Invalid_argument "unhashable agent") (fun () ->
      ignore (G4_routes.mail_live (`List [ item "a" [ ("agent", `List []) ] ])))

let registry_mail_live () =
  let item name meta = `Assoc [
    "name", `String name; "pid", `Int 17; "cwd", `String "/fixture";
    "created", `Float 123.5; "activity", `Int 124; "attached", `Int 0;
    "meta", `Assoc meta] in
  let identity name agent = `Assoc [
    "id", `String name; "created", `Float 123.5; "agent", `String agent] in
  let check registry label rows expected =
    match G4_routes.mail_live ~registry (`List rows) with
    | Error () -> Alcotest.fail (label ^ ": valid fixture list refused")
    | Ok actual -> Alcotest.(check string) label
        (Yojson.Safe.to_string (`List expected)) (Yojson.Safe.to_string (`List actual))
  in
  let registry = Client_registry.create ~required:[] [(module Mail_fixture_client.Client)] in
  let fake = `String "fixture-cli" in
  check registry "independent client, provenance fallback and exact incarnation" [
    item "direct" ["agent", fake];
    item "provenance" ["agent", `String "shell"; "known_agent", fake];
    item "global" ["agent", `String "claude"];
    item "shell" ["agent", `String "shell"];
    item "unknown" ["agent", `String "unknown"];
    item "wrong-provenance" ["agent", fake; "known_agent", `String "codex"];
  ] [identity "direct" "fixture-cli"; identity "provenance" "fixture-cli"];
  List.iter (fun value ->
    check registry "falsy provenance retains existing agent fallback"
      [item "fallback" ["agent", fake; "known_agent", value]]
      [identity "fallback" "fixture-cli"])
    [`Null; `Bool false; `Int 0; `String ""; `List []; `Assoc []];
  check registry "only notices owned by this actual registry exclude live mail" [
    item "owned" ["agent", fake; "notice", `String "fixture-observation-unavailable"];
    item "unknown" ["agent", fake; "notice", `String "unknown-notice"];
    item "builtin-unowned" ["agent", fake; "notice", `String "opencode-unsupported"];
    item "no-identity" ["notice", `String "fixture-observation-unavailable"];
    item "shell-owned" ["agent", `String "shell"; "notice", `String "fixture-observation-unavailable"];
  ] [identity "unknown" "fixture-cli"; identity "builtin-unowned" "fixture-cli"];
  List.iter (fun value ->
    check registry "malformed notice never invents owned status"
      [item "notice" ["agent", fake; "notice", value]] [identity "notice" "fixture-cli"])
    [`Null; `Int 1; `List []; `Assoc []];
  let subset = Client_registry.create ~required:[] [(module Mesh_clients.Codex)] in
  check subset "custom subset never consults global client membership" [
    item "codex" ["agent", `String "codex"];
    item "claude" ["agent", `String "claude"];
    item "alias" ["agent", `String "codex-yolo"];
    item "fake" ["agent", fake]
  ] [identity "codex" "codex"];
  let builtins = ["claude"; "codex"; "opencode"; "agy"; "copilot"; "gemini"; "pi"; "vibe"] in
  check Mesh_clients.registry "all eight existing live mail types retained"
    (List.map (fun agent -> item agent ["agent", `String agent]) builtins)
    (List.map (fun agent -> identity agent agent) builtins);
  List.iter (fun code ->
    check Mesh_clients.registry "existing owned startup notices exclude every live mail type"
      (List.map (fun agent -> item agent ["agent", `String agent; "notice", `String code]) builtins) [])
    ["opencode-unsupported"; "opencode-unreadable"];
  Alcotest.(check bool) "whole-list validation still precedes client selection" true
    (G4_routes.mail_live ~registry (`List [item "valid" ["agent", fake]; `Assoc ["name", `String "invalid"]]) = Error ());
  Alcotest.(check bool) "an empty registry does not grant mail to builtin names" true
    (G4_routes.mail_live ~registry:(Client_registry.create ~required:[] [])
      (`List [item "builtin" ["agent", `String "codex"]]) = Ok [])

let mail_live_python_compat () =
  let registry = Client_registry.create ~required:[] [(module Mail_fixture_client.Client)] in
  let item meta = `Assoc ["name", `String "same"; "pid", `Int 17; "cwd", `String "/";
    "created", `Int 123; "activity", `Int 124; "attached", `Int 0; "meta", `Assoc meta] in
  List.iter (fun agent ->
    Alcotest.check_raises "unhashable agent still raises before owned notice filtering"
      (Invalid_argument "unhashable agent") (fun () -> ignore (G4_routes.mail_live ~registry
        (`List [item ["agent", agent; "notice", `String "fixture-observation-unavailable"]]))))
    [`List []; `List [`String "fixture-cli"]; `Assoc []; `Assoc ["key", `Int 1]];
  List.iter (fun known ->
    Alcotest.check_raises "truthy unhashable known_agent still outranks agent"
      (Invalid_argument "unhashable agent") (fun () -> ignore (G4_routes.mail_live ~registry
        (`List [item ["agent", `String "fixture-cli"; "known_agent", known]]))))
    [`List [`String "fixture-cli"]; `Assoc ["key", `Int 1]];
  List.iter (fun agent -> Alcotest.(check bool) "hashable non-string agent retains refusal" true
    (G4_routes.mail_live ~registry (`List [item ["agent", agent]]) = Ok []))
    [`Null; `Int 1; `Bool true];
  Alcotest.(check bool) "integer incarnation is preserved without reconstruction" true
    (G4_routes.mail_live ~registry (`List [item ["agent", `String "fixture-cli"]]) =
      Ok [`Assoc ["id", `String "same"; "created", `Int 123; "agent", `String "fixture-cli"]])

let () =
  Alcotest.run "native_g4_g7a"
    [
      ( "routes",
        [
          Alcotest.test_case "native and forwarded" `Quick native_set;
          Alcotest.test_case "with G1" `Quick with_g1;
        ] );
      ( "request",
        [
          Alcotest.test_case "float()" `Quick py_float;
          Alcotest.test_case "request.query" `Quick query;
          Alcotest.test_case "_agent_mail_live" `Quick mail_live;
          Alcotest.test_case "registry-owned live mail clients and notices" `Quick registry_mail_live;
          Alcotest.test_case "live mail Python compatibility" `Quick mail_live_python_compat;
        ] );
    ]
