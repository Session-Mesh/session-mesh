(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The order of the production composition (Front_composition.sequence, the function Front_composition.compose
   runs on the front's owners): the store first, the approved requests scheduled last, the store released when a
   step fails. Each step records its name. *)

module C = Front_composition

exception Step_failed of string

let recorder ?fail () =
  let log = ref [] in
  let step name =
    log := name :: !log;
    if fail = Some name then raise (Step_failed name)
  in
  let steps =
    {
      C.open_store = (fun () -> step "open_store"; "store");
      close_store = (fun store -> step ("close_store " ^ store));
      launch_owner = (fun () -> step "launch_owner"; "launch");
      adopt_owner = (fun launch -> step ("adopt_owner " ^ launch); "adopt");
      restore_routes = (fun launch -> step ("restore_routes " ^ launch); [ "kill"; "discard"; "restore"; "rebind"; "new" ]);
      adopt_routes = (fun adopt -> step ("adopt_routes " ^ adopt); [ "adopt" ]);
      session_actions =
        (fun store launch -> step ("session_actions " ^ store ^ " " ^ launch); ("actions", [ "claim"; "decision" ]));
      provide_requests = (fun actions -> step ("provide_requests " ^ actions));
      start = (fun actions -> step ("start " ^ actions));
    }
  in
  (steps, fun () -> List.rev !log)

let order () =
  let steps, log = recorder () in
  let composed = C.sequence steps in
  Alcotest.(check (list string))
    "the store first, pending.json before any route, the start last"
    [
      "open_store";
      "launch_owner";
      "adopt_owner launch";
      "restore_routes launch";
      "adopt_routes adopt";
      "session_actions store launch";
      "provide_requests actions";
      "start actions";
    ]
    (log ());
  Alcotest.(check (list string))
    "the routes: restore, adopt, session actions"
    [ "kill"; "discard"; "restore"; "rebind"; "new"; "adopt"; "claim"; "decision" ]
    composed.routes;
  composed.close ();
  composed.close ();
  Alcotest.(check (list string)) "close releases the store once" [ "close_store store" ]
    (List.filteri (fun i _ -> i >= 8) (log ()))

let failure_closes name () =
  let steps, log = recorder ~fail:name () in
  Alcotest.check_raises "the step's exception goes on" (Step_failed name) (fun () -> ignore (C.sequence steps));
  let seen = log () in
  Alcotest.(check string) "the store closed last" "close_store store" (List.nth seen (List.length seen - 1));
  if name <> "start actions" then
    Alcotest.(check bool) "nothing scheduled after a failed step" false (List.mem "start actions" seen)

let refused_store () =
  let steps, log = recorder ~fail:"open_store" () in
  Alcotest.check_raises "a refused store" (Step_failed "open_store") (fun () -> ignore (C.sequence steps));
  Alcotest.(check (list string)) "nothing else ran, nothing to close" [ "open_store" ] (log ())

(* compose's slots: each step calls its own function of the deps, the start on the built actions *)
let slots () =
  let log = ref [] in
  let note line = log := line :: !log in
  let deps =
    {
      C.store = (fun () -> note "store"; "s");
      release = (fun s -> note ("release " ^ s));
      launch = (fun () -> note "launch"; "l");
      adopt = (fun l -> note ("adopt " ^ l); "a");
      restore = (fun l -> note ("restore " ^ l); [ "restore" ]);
      adopt_bound = (fun a -> note ("adopt_bound " ^ a); [ "adopt" ]);
      session_actions_on = (fun s l -> note ("session_actions_on " ^ s ^ " " ^ l); ("built", "listed", "actions"));
      routes_of = (fun (b, _, _) -> note ("routes_of " ^ b); [ "claim" ]);
      listed_of = (fun (_, listed, _) -> listed);
      provide = (fun listed -> note ("provide " ^ listed));
      actions_of = (fun (_, _, actions) -> actions);
      start_actions = (fun actions -> note ("start_actions " ^ actions));
    }
  in
  let composed = C.sequence (C.steps_of deps) in
  Alcotest.(check (list string))
    "each slot on its function"
    [
      "store";
      "launch";
      "adopt l";
      "restore l";
      "adopt_bound a";
      "session_actions_on s l";
      "routes_of built";
      "provide listed";
      "start_actions actions";
    ]
    (List.rev !log);
  Alcotest.(check (list string)) "the routes" [ "restore"; "adopt"; "claim" ] composed.routes;
  composed.close ();
  Alcotest.(check string) "close releases the store" "release s" (List.hd !log)

let off_by_default () =
  Alcotest.(check bool) "mesh-web does not own the store by default" false C.mesh_web.own_session_actions

let () =
  Alcotest.run "front_composition"
    [
      ( "order",
        [
          Alcotest.test_case "sequential steps" `Quick order;
          Alcotest.test_case "a refused store" `Quick refused_store;
          Alcotest.test_case "off by default" `Quick off_by_default;
          Alcotest.test_case "compose's slots" `Quick slots;
        ] );
      ( "failure",
        List.map
          (fun name -> Alcotest.test_case name `Quick (failure_closes name))
          [
            "launch_owner";
            "adopt_owner launch";
            "restore_routes launch";
            "adopt_routes adopt";
            "session_actions store launch";
            "provide_requests actions";
            "start actions";
          ] );
    ]
