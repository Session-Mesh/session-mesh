(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let interrupted_input_does_not_send_cleanup () =
  let sent = ref [] in
  let pty : (module Term_session.PTY) =
    (module struct
      type conn = { mutable attached : bool }

      let connect ~sw:_ = Ok { attached = false }

      let send _ (frame : Mesh_wire.frame) =
        sent := frame.kind :: !sent;
        if frame.kind = 'I' then Error `Closed else Ok ()

      let recv conn =
        if not conn.attached then (
          conn.attached <- true;
          Ok
            {
              Mesh_wire.kind = 'C';
              payload =
                {|{"ok":true,"input_ack_v2":{"slot":0,"generation":1},"pty_capabilities":["acknowledged_input_v2"]}|};
            })
        else Eio.Fiber.await_cancel ()

      let close _ = ()
    end)
  in
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let session = Lx_protocol.{ name = "alpha"; created = 1. } in
  let writer =
    match
      Local_extension_wiring.write pty ~clock:(Eio.Stdenv.clock env) ~sw session
    with
    | Ok writer -> writer
    | Error _ -> Alcotest.fail "writer attachment"
  in
  (match writer.input ~deadline:infinity ~check:(fun () -> true) "payload" with
  | `Closed -> ()
  | _ -> Alcotest.fail "interrupted input did not close");
  Alcotest.(check (list char)) "only attach and the failed input were sent"
    [ 'C'; 'I' ] (List.rev !sent)

let cancelled_input_then_reattach ~cancel_during_write () =
  let sent = ref [] in
  let started, set_started = Eio.Promise.create () in
  let continue_write, set_continue_write = Eio.Promise.create () in
  let cancel_context, set_cancel_context = Eio.Promise.create () in
  let attachments = ref 0 and closes = ref 0 in
  let pty : (module Term_session.PTY) =
    (module struct
      type conn = {
        mutable attached : bool;
        mutable closed : bool;
        first : bool;
        incoming : Mesh_wire.frame Eio.Stream.t;
      }

      let connect ~sw:_ =
        incr attachments;
        Ok { attached = false; closed = false; first = !attachments = 1;
             incoming = Eio.Stream.create max_int }

      let send conn (frame : Mesh_wire.frame) =
        sent := frame.kind :: !sent;
        if conn.closed then Error `Closed
        else (
          (match frame.kind, conn.first with
          | 'I', true ->
              Eio.Promise.resolve set_started ();
              if cancel_during_write then Eio.Promise.await continue_write
          | 'H', true ->
              (* The first ACK arrives after cancellation. Both attachments
                 start at sequence 1, but only the first input was accepted. *)
              Eio.Stream.add conn.incoming
                { Mesh_wire.kind = 'C'; payload = {|{"seq":1,"input_ack":true}|} }
          | 'I', false ->
              Eio.Stream.add conn.incoming
                { Mesh_wire.kind = 'C';
                  payload = {|{"seq":1,"input_ack":false,"reason":"input_pending"}|} }
          | _ -> ());
          Ok ())

      let recv conn =
        if not conn.attached then (
          conn.attached <- true;
          Ok
            {
              Mesh_wire.kind = 'C';
              payload =
                {|{"ok":true,"input_ack_v2":{"slot":0,"generation":1},"pty_capabilities":["acknowledged_input_v2"]}|};
            })
        else if conn.closed then Error `Closed
        else Ok (Eio.Stream.take conn.incoming)

      let close conn =
        if not conn.closed then (
          conn.closed <- true;
          incr closes;
          Eio.Stream.add conn.incoming { Mesh_wire.kind = 'X'; payload = "" })
    end)
  in
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let session = Lx_protocol.{ name = "alpha"; created = 1. } in
  let attach () =
    match Local_extension_wiring.write pty ~clock:(Eio.Stdenv.clock env) ~sw session with
    | Ok writer -> writer
    | Error _ -> Alcotest.fail "writer attachment"
  in
  let writer = attach () in
  (* This sibling keeps the cancellation trigger outside the input fiber's
     cancellation context. In the first case it interrupts a pending send; in
     the second it interrupts only the wait for the host ACK. *)
  Eio.Fiber.fork ~sw (fun () ->
      Eio.Promise.await started;
      Eio.Cancel.cancel (Eio.Promise.await cancel_context) Exit;
      if cancel_during_write then Eio.Promise.resolve set_continue_write ());
  let cancelled =
    Eio.Cancel.sub (fun context ->
        Eio.Promise.resolve set_cancel_context context;
        try
          ignore (writer.input ~deadline:infinity ~check:(fun () -> true) "first");
          false
        with Eio.Cancel.Cancelled _ -> true)
  in
  Alcotest.(check bool) "input cancellation observed after a framed write" true cancelled;
  Alcotest.(check (list char)) "cleanup follows the complete input frame"
    [ 'C'; 'I'; 'H' ] (List.rev !sent);
  Alcotest.(check int) "cancelled attachment closed" 1 !closes;
  (match writer.input ~deadline:infinity ~check:(fun () -> true) "second" with
  | `Closed -> ()
  | _ -> Alcotest.fail "a cancelled attachment was reused");
  writer.close ();
  let fresh = attach () in
  (match fresh.input ~deadline:infinity ~check:(fun () -> true) "second" with
  | `Refused "input_pending" -> ()
  | _ -> Alcotest.fail "a late ACK answered a different input");
  Alcotest.(check (list char)) "second input waits for its own attachment"
    [ 'C'; 'I'; 'H'; 'C'; 'I'; 'H' ] (List.rev !sent);
  fresh.close ()

let cancelled_write_finishes_before_cleanup () =
  cancelled_input_then_reattach ~cancel_during_write:true ()

let cancelled_ack_wait_retires_attachment () =
  cancelled_input_then_reattach ~cancel_during_write:false ()

let timed_out_frame_closes_connection blocked () =
  let sent = ref [] in
  let did_close = ref false in
  let acks = Eio.Stream.create 1 in
  let block, _never_release = Eio.Promise.create () in
  let pty : (module Term_session.PTY) =
    (module struct
      type conn = { mutable attached : bool; mutable closed : bool }

      let connect ~sw:_ = Ok { attached = false; closed = false }

      let send conn (frame : Mesh_wire.frame) =
        sent := frame.kind :: !sent;
        if conn.closed then Error `Closed
        else if frame.kind = blocked then (Eio.Promise.await block; Ok ())
        else (
          if frame.kind = 'I' then Eio.Stream.add acks ();
          Ok ())

      let recv conn =
        if not conn.attached then (
          conn.attached <- true;
          Ok
            {
              Mesh_wire.kind = 'C';
              payload =
                {|{"ok":true,"input_ack_v2":{"slot":0,"generation":1},"pty_capabilities":["acknowledged_input_v2"]}|};
            })
        else if conn.closed then Error `Closed
        else if blocked = 'H' then (
          Eio.Stream.take acks;
          Ok { Mesh_wire.kind = 'C'; payload = {|{"seq":1,"input_ack":true}|} })
        else Eio.Fiber.await_cancel ()

      let close conn =
        conn.closed <- true;
        did_close := true
    end)
  in
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let session = Lx_protocol.{ name = "alpha"; created = 1. } in
  let writer =
    match
      Local_extension_wiring.write pty ~clock:(Eio.Stdenv.clock env) ~sw session
    with
    | Ok writer -> writer
    | Error _ -> Alcotest.fail "writer attachment"
  in
  (match blocked, writer.input ~deadline:infinity ~check:(fun () -> true) "blocked" with
  | 'I', `Closed | 'H', `Detached `Done -> ()
  | _ -> Alcotest.fail "the outcome must reflect the input ACK");
  (match writer.resize ~deadline:infinity ~check:(fun () -> true) ~rows:24 ~cols:80 with
  | `Closed -> ()
  | _ -> Alcotest.fail "resize used a retired attachment");
  Alcotest.(check (list char)) "no frame follows a partial frame"
    (if blocked = 'I' then [ 'C'; 'I' ] else [ 'C'; 'I'; 'H' ]) (List.rev !sent);
  Alcotest.(check bool) "the timed-out byte stream was closed" true !did_close;
  writer.close ()

let host_answer_budget_includes_frame_ack_and_cleanup () =
  let run ~send_ack () =
    Eio_main.run @@ fun env ->
    let clock = Eio_mock.Clock.make () in
    let real = Eio.Stdenv.clock env in
    Eio.Switch.run @@ fun sw ->
    let sent = ref [] in
    let closed = ref false in
    let incoming = Eio.Stream.create 4 in
    let block_cleanup, _never_release = Eio.Promise.create () in
    let cleanup_started, mark_cleanup_started = Eio.Promise.create () in
    let pty : (module Term_session.PTY) =
      (module struct
        type conn = { mutable attached : bool }

        let connect ~sw:_ = Ok { attached = false }

        let send _ (frame : Mesh_wire.frame) =
          sent := frame.kind :: !sent;
          (match frame.kind with
          | 'I' ->
              Eio_mock.Clock.set_time clock (Eio.Time.now clock +. 0.06);
              if send_ack then
                Eio.Stream.add incoming
                  { Mesh_wire.kind = 'C'; payload = {|{"seq":1,"input_ack":true}|} }
          | 'H' ->
              Eio.Promise.resolve mark_cleanup_started ();
              Eio.Promise.await block_cleanup
          | _ -> ());
          Ok ()

        let recv conn =
          if not conn.attached then (
            conn.attached <- true;
            Ok
              {
                Mesh_wire.kind = 'C';
                payload =
                  {|{"ok":true,"input_ack_v2":{"slot":0,"generation":1},"pty_capabilities":["acknowledged_input_v2"]}|};
              })
          else Ok (Eio.Stream.take incoming)

        let close _ = closed := true
      end)
    in
    let session = Lx_protocol.{ name = "alpha"; created = 1. } in
    let writer =
      match
        Local_extension_wiring.write pty
          ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t) ~sw session
      with
      | Ok writer -> writer
      | Error _ -> Alcotest.fail "writer attachment"
    in
    let started = Eio.Time.now clock in
    let answer = ref None in
    Eio.Time.with_timeout_exn real 5. (fun () ->
        Eio.Fiber.both
          (fun () ->
            answer :=
              Some
                (writer.input ~deadline:(started +. 0.1) ~check:(fun () -> true) "payload"))
          (fun () ->
            if send_ack then Eio.Promise.await cleanup_started;
            while !answer = None do
              ignore (Eio_mock.Clock.try_advance clock);
              Eio.Fiber.yield ()
            done));
    let elapsed = Eio.Time.now clock -. started in
    let answer = Option.get !answer in
    Alcotest.(check (float 0.001)) "the shared budget, independent of scheduler timing"
      0.1 elapsed;
    Alcotest.(check bool) "the expired attachment closed" true !closed;
    Alcotest.(check (list char)) "cleanup cannot exceed the remaining window"
      (if send_ack then [ 'C'; 'I'; 'H' ] else [ 'C'; 'I' ]) (List.rev !sent);
    Alcotest.(check string) "ACK result is retained when cleanup times out"
      (if send_ack then "detached_done" else "timeout")
      (match answer with
      | `Detached `Done -> "detached_done"
      | `Timeout -> "timeout"
      | _ -> "other");
    writer.close ()
  in
  run ~send_ack:false ();
  run ~send_ack:true ()

let () =
  Alcotest.run "local_extension_wiring"
    [ ( "writer",
        [ Alcotest.test_case "no H after interrupted I" `Quick interrupted_input_does_not_send_cleanup;
          Alcotest.test_case "finish a cancelled input frame before cleanup" `Quick
            cancelled_write_finishes_before_cleanup;
          Alcotest.test_case "retire after ACK cancellation" `Quick
            cancelled_ack_wait_retires_attachment;
          Alcotest.test_case "close after a timed-out input write" `Quick
            (timed_out_frame_closes_connection 'I');
          Alcotest.test_case "preserve ACK and close after timed-out cleanup" `Quick
            (timed_out_frame_closes_connection 'H');
          Alcotest.test_case "share the host-answer deadline" `Quick
            host_answer_budget_includes_frame_ack_and_cleanup ] ) ]
