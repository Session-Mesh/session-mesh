(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* What the front's stop relies on: the bound on the session actions' stop (Front_main.bounded_stop), and the
   registry hold settled by a relaunch that is cancelled (Session_relaunch.settle_hold). *)

(* a task held in a system thread, as a store statement: the stop that awaits it returns at the bound, not when the
   statement ends *)
let bounded () =
  Eio_main.run @@ fun env ->
  let clock = Eio.Stdenv.clock env in
  Eio.Switch.run @@ fun sw ->
  let ended, resolve = Eio.Promise.create () in
  Eio.Fiber.fork ~sw (fun () ->
      Eio_unix.run_in_systhread (fun () -> Unix.sleepf 2.0);
      Eio.Promise.resolve resolve ());
  let began = Unix.gettimeofday () in
  let outcome = Front_main.bounded_stop ~clock ~limit:0.2 (fun () -> Eio.Promise.await ended) in
  let took = Unix.gettimeofday () -. began in
  Alcotest.(check bool) "timed out" true (outcome = `Timed_out);
  Alcotest.(check bool) (Printf.sprintf "at the bound (%.2f s)" took) true (took < 1.0);
  Alcotest.(check bool) "a stop within the bound" true
    (Front_main.bounded_stop ~clock ~limit:5. (fun () -> Eio.Promise.await ended) = `Stopped)

(* the relaunch's finally (G7b_relaunch.settling) in a cancelled context: the hold is still settled, and the
   cancellation goes on *)
let settled_when_cancelled () =
  Eio_main.run @@ fun _ ->
  let settled = ref false in
  (match
     Eio.Cancel.sub (fun cc ->
         Fun.protect
           ~finally:(fun () -> Session_relaunch.settle_hold (fun () -> settled := true))
           (fun () ->
             Eio.Cancel.cancel cc Exit;
             Eio.Fiber.yield ()))
   with
  | () -> Alcotest.fail "the cancelled relaunch went on"
  | exception Eio.Cancel.Cancelled _ -> ()
  | exception Fun.Finally_raised e -> Alcotest.fail ("the hold was not settled: " ^ Printexc.to_string e));
  Alcotest.(check bool) "the hold settled" true !settled

let () =
  Alcotest.run "front_stop"
    [
      ( "stop",
        [
          Alcotest.test_case "bounded, with a task in a system thread" `Quick bounded;
          Alcotest.test_case "the hold settled by a cancelled relaunch" `Quick settled_when_cancelled;
        ] );
    ]
