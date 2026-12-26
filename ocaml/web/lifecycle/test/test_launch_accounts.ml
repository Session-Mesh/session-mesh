(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Launch_accounts.run_program: server.py's _accounts_program against a fake mesh-platform *)

let script dir body =
  let path = Filename.concat dir "mesh-platform" in
  Out_channel.with_open_gen [ Open_wronly; Open_creat; Open_trunc ] 0o700 path (fun oc ->
      output_string oc ("#!/bin/sh\n" ^ body ^ "\n"));
  path

let answer =
  Alcotest.testable
    (fun ppf -> function
      | Ok j -> Fmt.pf ppf "Ok %s" (Yojson.Safe.to_string j)
      | Error { Launch_accounts.message; code } ->
          Fmt.pf ppf "Error (%s, %s)" message (Option.value code ~default:"None"))
    (fun a b ->
      match (a, b) with
      | Ok a, Ok b -> Yojson.Safe.equal a b
      | Error (a : Launch_accounts.unavailable), Error b -> a.code = b.code && (a.message = b.message || a.message = "*")
      | _ -> false)

let () =
  Eio_main.run @@ fun env ->
  let mgr = Eio.Stdenv.process_mgr env and clock = Eio.Stdenv.clock env in
  let dir = Filename.temp_dir "launch-accounts-" "" in
  let invoke ~clock ?(on_phase = ignore) ?stdin ?timeout body =
    let command = Option.map (script dir) body in
    let phase = ref None and expired = ref None in
    let enter name = phase := Some name; on_phase name in
    let observe = function
      | Helper_process.For_testing.Reading -> enter "reading"
      | Await_exit -> enter "await_exit"
      | Timed_out -> expired := !phase
    in
    let result =
      Helper_process.For_testing.observe_whole observe @@ fun () ->
      Launch_accounts.run_program
        (Launch_accounts.runner ~mgr ~clock ~command ~env:[ ("PATH", "/usr/bin:/bin") ])
        ?stdin ?timeout [ "list"; "/x/accounts.json" ]
    in
    Option.iter (Printf.eprintf "helper deadline phase=%s\n%!") !expired;
    (result, !expired)
  in
  let run ?stdin ?timeout body = fst (invoke ~clock ?stdin ?timeout body) in
  let deadline expected body () =
    (* Advance the shared deadline only once the intended operation has begun. *)
    let mock = Eio_mock.Clock.make () in
    let entered, signal = Eio.Promise.create () in
    let on_phase phase = if phase = expected then Eio.Promise.resolve signal () in
    let (result, phase), () =
      Eio.Time.with_timeout_exn clock 5. @@ fun () ->
      Eio.Fiber.pair
        (fun () -> invoke ~clock:mock ~on_phase (Some body))
        (fun () -> Eio.Promise.await entered; Eio_mock.Clock.advance mock)
    in
    Alcotest.check (Alcotest.option Alcotest.string) "deadline phase" (Some expected) phase;
    Alcotest.check Alcotest.bool "unchanged public error" true
      (result = Error { Launch_accounts.message = "mesh-platform did not answer"; code = Some "helper-unavailable" })
  in
  let unavailable = Error { Launch_accounts.message = "*"; code = Some "helper-unavailable" } in
  Alcotest.run ~and_exit:false "launch_accounts"
    [
      ( "program",
        [
          Alcotest.test_case "the arguments and the answer" `Quick (fun () ->
              Alcotest.check answer "ok" (Ok (`Assoc [ ("args", `String "accounts list /x/accounts.json") ]))
                (run (Some {|printf '{"args": "%s"}' "$*"|})));
          Alcotest.test_case "a refusal" `Quick (fun () ->
              Alcotest.check answer "code" (Error { message = "no such alias"; code = Some "unknown" })
                (run (Some {|echo '{"error": "no such alias", "code": "unknown"}'; exit 2|})));
          Alcotest.test_case "a refusal without code" `Quick (fun () ->
              Alcotest.check answer "none" (Error { message = "[1]"; code = None }) (run (Some "echo '[1]'; exit 1")));
          Alcotest.test_case "exit 0 with no object" `Quick (fun () ->
              Alcotest.check answer "list" (Error { message = "[1]"; code = None }) (run (Some "echo '[1]'")));
          Alcotest.test_case "not json" `Quick (fun () ->
              Alcotest.check answer "value error" (Error { message = "*"; code = None }) (run (Some "echo nope")));
          Alcotest.test_case "no program" `Quick (fun () ->
              Alcotest.check answer "missing" unavailable (run None));
          Alcotest.test_case "no answer in time" `Quick (fun () ->
              Alcotest.check answer "timeout" unavailable (run ~timeout:0.2 (Some "sleep 5")));
          Alcotest.test_case "stdin" `Quick (fun () ->
              Alcotest.check answer "echoed" (Ok (`Assoc [ ("got", `Int 1) ]))
                (run ~stdin:{|{"got": 1}|} (Some "cat")));
        ] );
      ( "deadline",
        [
          Alcotest.test_case "waiting for output" `Quick (deadline "reading" "exec sleep 30");
          Alcotest.test_case "waiting for exit after output closes" `Quick
            (deadline "await_exit" {|printf '{}'; exec 1>&-; exec sleep 30|});
        ] );
    ]
