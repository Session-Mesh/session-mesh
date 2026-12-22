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

let () =
  Alcotest.run "local_extension_wiring"
    [ ("writer", [ Alcotest.test_case "no H after interrupted I" `Quick
                     interrupted_input_does_not_send_cleanup ]) ]
