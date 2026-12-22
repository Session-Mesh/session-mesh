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
  (match writer.input ~check:(fun () -> true) "payload" with
  | `Closed -> ()
  | _ -> Alcotest.fail "interrupted input did not close");
  Alcotest.(check (list char)) "only attach and the failed input were sent"
    [ 'C'; 'I' ] (List.rev !sent)

let cancelled_input_then_reuse ~cancel_during_write () =
  let sent = ref [] in
  let started, set_started = Eio.Promise.create () in
  let continue_write, set_continue_write = Eio.Promise.create () in
  let cancel_context, set_cancel_context = Eio.Promise.create () in
  let incoming = Eio.Stream.create max_int in
  let pty : (module Term_session.PTY) =
    (module struct
      type conn = { mutable attached : bool; mutable closed : bool }

      let connect ~sw:_ = Ok { attached = false; closed = false }

      let send conn (frame : Mesh_wire.frame) =
        sent := frame.kind :: !sent;
        if conn.closed then Error `Closed
        else if frame.kind = 'I' then (
          let number = List.length (List.filter (( = ) 'I') !sent) in
          if number = 1 then (
            Eio.Promise.resolve set_started ();
            if cancel_during_write then Eio.Promise.await continue_write)
          else
            Eio.Stream.add incoming
              {
                Mesh_wire.kind = 'C';
                payload = {|{"seq":1,"input_ack":true}|};
              };
          Ok ())
        else Ok ()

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
        else Ok (Eio.Stream.take incoming)

      let close conn =
        if not conn.closed then (
          conn.closed <- true;
          Eio.Stream.add incoming { Mesh_wire.kind = 'X'; payload = "" })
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
          ignore (writer.input ~check:(fun () -> true) "first");
          false
        with Eio.Cancel.Cancelled _ -> true)
  in
  Alcotest.(check bool) "input cancellation observed after a framed write" true cancelled;
  Alcotest.(check (list char)) "cleanup follows the complete input frame"
    [ 'C'; 'I'; 'H' ] (List.rev !sent);
  (match writer.input ~check:(fun () -> true) "second" with
  | `Done -> ()
  | _ -> Alcotest.fail "connection was not reusable after ACK wait cancellation");
  Alcotest.(check (list char)) "a later input and its cleanup use the same connection"
    [ 'C'; 'I'; 'H'; 'I'; 'H' ] (List.rev !sent);
  writer.close ()

let cancelled_write_finishes_before_cleanup () =
  cancelled_input_then_reuse ~cancel_during_write:true ()

let cancelled_ack_wait_keeps_connection_reusable () =
  cancelled_input_then_reuse ~cancel_during_write:false ()

let timed_out_input_write_closes_connection () =
  let sent = ref [] in
  let did_close = ref false in
  let block, _never_release = Eio.Promise.create () in
  let pty : (module Term_session.PTY) =
    (module struct
      type conn = { mutable attached : bool; mutable closed : bool }

      let connect ~sw:_ = Ok { attached = false; closed = false }

      let send conn (frame : Mesh_wire.frame) =
        sent := frame.kind :: !sent;
        if conn.closed then Error `Closed
        else if frame.kind = 'I' then (Eio.Promise.await block; Ok ())
        else Ok ()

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
  (match writer.input ~check:(fun () -> true) "blocked" with
  | `Closed -> ()
  | _ -> Alcotest.fail "a timed-out input write did not close");
  Alcotest.(check (list char)) "no cleanup follows a partial frame"
    [ 'C'; 'I' ] (List.rev !sent);
  Alcotest.(check bool) "the timed-out byte stream was closed" true !did_close;
  writer.close ()

let () =
  Alcotest.run "local_extension_wiring"
    [ ( "writer",
        [ Alcotest.test_case "no H after interrupted I" `Quick interrupted_input_does_not_send_cleanup;
          Alcotest.test_case "finish a cancelled input frame before cleanup" `Quick
            cancelled_write_finishes_before_cleanup;
          Alcotest.test_case "connection reuse after ACK cancellation" `Quick
            cancelled_ack_wait_keeps_connection_reusable;
          Alcotest.test_case "close after a timed-out input write" `Quick
            timed_out_input_write_closes_connection ] ) ]
