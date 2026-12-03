(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The order of the production composition (Front_composition.sequence, the function Front_composition.store_owner
   runs): the store first, when the configuration is given and before the listing's owners exist; the approved
   requests scheduled only when the composed start is run, after every other step; the store released when a step
   fails or the start fails. Each step records its name. *)

module C = Front_composition

exception Step_failed of string

let recorder ?fail ?(start = Ok ()) () =
  let log = ref [] in
  let step name =
    log := name :: !log;
    if fail = Some name then raise (Step_failed name)
  in
  let steps =
    {
      C.open_store = (fun () -> step "open_store"; "store");
      close_store = (fun store -> step ("close_store " ^ store));
      launch_owner = (fun ctx -> step ("launch_owner " ^ ctx); "launch");
      adopt_owner = (fun _ launch -> step ("adopt_owner " ^ launch); "adopt");
      restore_routes = (fun _ launch -> step ("restore_routes " ^ launch); [ "kill"; "discard"; "restore"; "rebind"; "new" ]);
      history_routes = (fun _ launch -> step ("history_routes " ^ launch); [ "history"; "resume" ]);
      adopt_routes = (fun _ adopt -> step ("adopt_routes " ^ adopt); [ "adopt" ]);
      session_actions =
        (fun _ store launch -> step ("session_actions " ^ store ^ " " ^ launch); ("actions", [ "claim"; "decision" ]));
      provide_requests = (fun _ actions -> step ("provide_requests " ^ actions));
      start = (fun actions -> step ("start " ^ actions); start);
      stop = (fun actions -> step ("stop " ^ actions));
    }
  in
  (steps, fun () -> List.rev !log)

let composed_steps =
  [
    "launch_owner owners";
    "adopt_owner launch";
    "restore_routes launch";
    "history_routes launch";
    "adopt_routes adopt";
    "session_actions store launch";
    "provide_requests actions";
  ]

let order () =
  let steps, log = recorder () in
  let compose = C.sequence steps in
  Alcotest.(check (list string)) "the store alone, as soon as the configuration is given" [ "open_store" ] (log ());
  let composed = compose "owners" in
  Alcotest.(check (list string)) "pending.json before any route, nothing scheduled yet" ("open_store" :: composed_steps)
    (log ());
  Alcotest.(check (list string))
    "the routes: restore, History, adopt, session actions"
    [ "kill"; "discard"; "restore"; "rebind"; "new"; "history"; "resume"; "adopt"; "claim"; "decision" ]
    composed.routes;
  Alcotest.(check bool) "the start succeeds" true (composed.start () = Ok ());
  Alcotest.(check bool) "a second start does nothing" true (composed.start () = Ok ());
  composed.stop ();
  composed.close ();
  composed.close ();
  Alcotest.(check (list string))
    "start once, then stop, then close releases the store once"
    (("open_store" :: composed_steps) @ [ "start actions"; "stop actions"; "close_store store" ])
    (log ())

let failure_closes name () =
  let steps, log = recorder ~fail:name () in
  let compose = C.sequence steps in
  Alcotest.check_raises "the step's exception goes on" (Step_failed name) (fun () -> ignore (compose "owners"));
  let seen = log () in
  Alcotest.(check string) "the store closed last" "close_store store" (List.nth seen (List.length seen - 1));
  Alcotest.(check bool) "nothing scheduled after a failed step" false (List.mem "start actions" seen)

let start_raises () =
  let steps, log = recorder ~fail:"start actions" () in
  let composed = C.sequence steps "owners" in
  Alcotest.check_raises "the start's exception goes on" (Step_failed "start actions") (fun () -> ignore (composed.start ()));
  Alcotest.(check string) "the store closed" "close_store store" (List.nth (log ()) (List.length (log ()) - 1))

(* the store's read failing at the start: the start fails, with the store closed, and is not retried *)
let start_fails () =
  let steps, log = recorder ~start:(Error "unreadable") () in
  let composed = C.sequence steps "owners" in
  Alcotest.(check bool) "the start fails" true (composed.start () = Error "unreadable");
  Alcotest.(check (list string))
    "the store closed after the failed start"
    (("open_store" :: composed_steps) @ [ "start actions"; "close_store store" ])
    (log ());
  composed.close ();
  Alcotest.(check int) "closed once" 1 (List.length (List.filter (( = ) "close_store store") (log ())))

let refused_store () =
  let steps, log = recorder ~fail:"open_store" () in
  Alcotest.check_raises "a refused store" (Step_failed "open_store") (fun () -> ignore (C.sequence steps : string -> string C.composed));
  Alcotest.(check (list string)) "nothing else ran, nothing to close" [ "open_store" ] (log ())

(* the production slots: each step calls its own function of the deps, the start and the stop on the built
   actions, and only when the composed start and stop are run *)
let slots () =
  let log = ref [] in
  let note line = log := line :: !log in
  let deps =
    {
      C.store = (fun () -> note "store"; "s");
      release = (fun s -> note ("release " ^ s));
      launch = (fun ctx -> note ("launch " ^ ctx); "l");
      adopt = (fun _ l -> note ("adopt " ^ l); "a");
      restore = (fun _ l -> note ("restore " ^ l); [ "restore" ]);
      history = (fun _ l -> note ("history " ^ l); [ "history" ]);
      adopt_bound = (fun _ a -> note ("adopt_bound " ^ a); [ "adopt" ]);
      session_actions_on = (fun _ s l -> note ("session_actions_on " ^ s ^ " " ^ l); ("built", "listed", "actions"));
      routes_of = (fun (b, _, _) -> note ("routes_of " ^ b); [ "claim" ]);
      listed_of = (fun (_, listed, _) -> listed);
      provide = (fun _ listed -> note ("provide " ^ listed));
      actions_of = (fun (_, _, actions) -> actions);
      start_actions = (fun actions -> note ("start_actions " ^ actions); Ok ());
      stop_actions = (fun actions -> note ("stop_actions " ^ actions));
    }
  in
  let compose = C.sequence (C.steps_of deps) in
  Alcotest.(check (list string)) "the store alone first" [ "store" ] (List.rev !log);
  let composed = compose "owners" in
  Alcotest.(check (list string))
    "each slot on its function, nothing started"
    [
      "store";
      "launch owners";
      "adopt l";
      "restore l";
      "history l";
      "adopt_bound a";
      "session_actions_on s l";
      "routes_of built";
      "provide listed";
    ]
    (List.rev !log);
  Alcotest.(check (list string)) "the routes" [ "restore"; "history"; "adopt"; "claim" ] composed.routes;
  Alcotest.(check bool) "started" true (composed.start () = Ok ());
  Alcotest.(check string) "the start on the built actions" "start_actions actions" (List.hd !log);
  composed.stop ();
  Alcotest.(check string) "the stop on the built actions" "stop_actions actions" (List.hd !log);
  composed.close ();
  Alcotest.(check string) "close releases the store" "release s" (List.hd !log)

let off_by_default () =
  Alcotest.(check bool) "mesh-web does not own the store by default" false C.mesh_web.own_session_actions

let () =
  Alcotest.run "front_composition"
    [
      ( "order",
        [
          Alcotest.test_case "sequential steps, the start apart" `Quick order;
          Alcotest.test_case "a refused store" `Quick refused_store;
          Alcotest.test_case "off by default" `Quick off_by_default;
          Alcotest.test_case "compose's slots" `Quick slots;
        ] );
      ( "failure",
        List.map
          (fun name -> Alcotest.test_case name `Quick (failure_closes name))
          [
            "launch_owner owners";
            "adopt_owner launch";
            "restore_routes launch";
            "history_routes launch";
            "adopt_routes adopt";
            "session_actions store launch";
            "provide_requests actions";
          ]
        @ [
            Alcotest.test_case "the start raises" `Quick start_raises;
            Alcotest.test_case "the start fails" `Quick start_fails;
          ] );
    ]
