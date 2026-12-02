(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Worker = Dictation_worker

let stub =
  let filename = Sys.argv.(1) in
  if Filename.is_relative filename then Filename.concat (Sys.getcwd ()) filename
  else filename

let gen n = Option.get (Mesh_generation.parse (string_of_int n))

let with_worker ?(enabled = true) ?(node = stub) ?(invalid = false)
    ?(random_bytes = fun length -> String.make length '\234') run =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio.Stdenv.clock env in
  let generation = ref (Some (gen 0)) in
  let getenv = function
    | "MESH_NODE" -> Some node
    | "MESH_WHISPER_URL" when enabled -> Some "unused"
    | _ -> None
  in
  let environ =
    [|
      "PATH=/bin:/usr/bin";
      "MESH_UNRELATED=fixture";
      "MESH_WHISPER_UNIT_TEST=yes";
      ("MESH_WHISPER_UNIT_INVALID=" ^ if invalid then "yes" else "no");
    |]
  in
  let worker =
    Worker.start ~sw
      ~mgr:(Eio.Stdenv.process_mgr env)
      ~net:(Eio.Stdenv.net env) ~clock ~install_dir:"/unused"
      ~inventory:"/unused/worker-test-pty.sock" ~getenv ~environ
      ~generation:(fun () -> !generation)
      ~random_bytes
  in
  Fun.protect
    ~finally:(fun () -> Worker.shutdown worker)
    (fun () -> run worker generation clock)

let expect_disabled expected worker _ _ =
  match Worker.state worker with
  | Ok () -> Alcotest.fail "unexpected worker startup"
  | Error why ->
      Alcotest.(check string) "disabled reason" expected (Worker.reason why)

let startup () =
  with_worker ~enabled:false (expect_disabled "not_configured");
  with_worker ~node:"relative" (expect_disabled "invalid_configuration");
  with_worker ~node:"/missing/worker-test-node"
    (expect_disabled "runtime_unavailable");
  with_worker ~invalid:true (expect_disabled "invalid_configuration");
  with_worker
    ~random_bytes:(fun _ -> failwith "unavailable")
    (expect_disabled "worker_failed")

let entered worker run =
  match Worker.with_slot worker run with
  | Ok value -> value
  | Error `Busy -> Alcotest.fail "worker transfer capacity leaked"

let slots () =
  with_worker (fun worker _ _ ->
      Alcotest.(check bool) "worker ready" true (Worker.state worker = Ok ());
      let rec full count =
        if count = 0 then
          Alcotest.(check bool)
            "33rd transfer is busy" true
            (Worker.with_slot worker (fun _ -> ()) = Error `Busy)
        else entered worker (fun _ -> full (count - 1))
      in
      full 32;
      Alcotest.check_raises "release after exception" Exit (fun () ->
          entered worker (fun _ -> raise Exit));
      let inside, notify = Eio.Promise.create () in
      Eio.Fiber.first
        (fun () ->
          entered worker (fun _ ->
              Eio.Promise.resolve notify ();
              Eio.Fiber.await_cancel ()))
        (fun () -> Eio.Promise.await inside);
      full 32;
      let expired = entered worker Fun.id in
      Alcotest.(check bool)
        "slot cannot be reused after release" true
        (Worker.relay expired (gen 0) Worker.Config ~headers:[] ~body:None
        = Error Worker.Unavailable))

let query slot generation =
  match Worker.relay slot generation Worker.Config ~headers:[] ~body:None with
  | Ok (200, body) -> body
  | Ok _ | Error _ -> Alcotest.fail "test worker did not answer config"

let unexpected_exit () =
  with_worker (fun worker _ clock ->
      let open Yojson.Safe.Util in
      let socket =
        entered worker (fun slot ->
            query slot (gen 0) |> member "socket" |> to_string)
      in
      entered worker (fun slot ->
          Alcotest.(check bool)
            "exit during a request returns unavailable" true
            (Worker.relay slot (gen 0) (Worker.Job "exit-without-cleanup")
               ~headers:[] ~body:None
            = Error Worker.Unavailable));
      Eio.Time.with_timeout_exn clock 2. (fun () ->
          let rec wait () =
            match Worker.state worker with
            | Error why
              when Worker.reason why = "worker_failed"
                   && not (Sys.file_exists (Filename.dirname socket)) ->
                ()
            | Ok () | Error _ ->
                Eio.Time.sleep clock 0.01;
                wait ()
          in
          wait ()))

let principal () =
  with_worker (fun worker generation _ ->
      let change epoch = generation := Some (gen epoch) in
      let rotations slot epoch expected =
        let open Yojson.Safe.Util in
        let state = query slot (gen epoch) in
        Alcotest.(check int)
          "epoch rotations" expected
          (member "rotations" state |> to_int);
        Alcotest.(check int)
          "epoch reads" expected
          (member "reads" state |> to_int);
        member "socket" state |> to_string
      in
      let socket =
        entered worker (fun slot ->
            ignore (rotations slot 0 0);
            change 1;
            Alcotest.(check bool)
              "old generation cannot be confirmed" true
              (Worker.sync_principal worker (gen 0)
              = Error Worker.Generation_changed);
            Alcotest.(check bool)
              "cannot relay before confirming" true
              (Worker.relay slot (gen 1) Worker.Config ~headers:[] ~body:None
              = Error Worker.Unavailable);
            Alcotest.(check bool)
              "re-read and rotate after the lost acknowledgement" true
              (Worker.sync_principal worker (gen 1) = Ok ());
            ignore (rotations slot 1 2);
            Alcotest.(check bool)
              "a confirmed generation is cached" true
              (Worker.sync_principal worker (gen 1) = Ok ());
            ignore (rotations slot 1 2);
            change 2;
            Worker.confirm_current worker;
            rotations slot 2 3)
      in
      Worker.shutdown worker;
      Alcotest.(check bool)
        "private directory removed at shutdown" false
        (Sys.file_exists (Filename.dirname socket)))

let () =
  let argv = [| Sys.argv.(0) |] in
  Alcotest.run ~argv "dictation worker"
    [
      ( "lifecycle",
        [
          Alcotest.test_case "startup states" `Quick startup;
          Alcotest.test_case "cleanup after an unexpected exit" `Quick
            unexpected_exit;
        ] );
      ( "transfer",
        [
          Alcotest.test_case "slots and failures" `Quick slots;
          Alcotest.test_case "principal epoch" `Quick principal;
        ] );
    ]
