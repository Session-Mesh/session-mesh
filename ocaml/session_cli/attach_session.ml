(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type outcome = Detached | Host_lost | Interrupted

let handshake ~socket ~name ~rows ~cols =
  let fd = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  let fail failure =
    (try Unix.close fd with Unix.Unix_error _ -> ());
    Error failure
  in
  let deadline = Pty_host.monotonic () +. 5. in
  match Unix.connect fd (Unix.ADDR_UNIX socket) with
  | exception Unix.Unix_error (e, _, _) ->
      fail (Pty_host.Unreachable (Unix.error_message e))
  | () -> (
      let request =
        `Assoc
          [
            ("op", `String "attach");
            ("name", `String name);
            ("rows", `Int rows);
            ("cols", `Int cols);
          ]
      in
      match Pty_host.write_all fd (Pty_host.encode_request request) with
      | Error failure -> fail failure
      | Ok () -> (
          match Pty_host.read_frame fd ~deadline:(Some deadline) with
          | Error failure -> fail failure
          | Ok (Pty_host.Control, payload) -> (
              match
                Mesh_jsonl_value.decode
                  {
                    Mesh_jsonl_value.default_limits with
                    max_bytes = 256 * 1024;
                  }
                  payload
              with
              | Ok (`Assoc fields)
                when List.assoc_opt "ok" fields = Some (`Bool true)
                     && not (List.mem_assoc "outcome" fields) ->
                  Ok fd
              | Ok _ -> fail (Pty_host.Protocol "terminal attachment refused")
              | Error e ->
                  fail (Pty_host.Protocol (Mesh_jsonl_value.error_message e)))
          | Ok ((Data | Resize | End | Other _), _) ->
              fail (Pty_host.Protocol "terminal attachment refused")))

(* SIGWINCH is 28 on Linux and macOS; the standard library names no such signal. *)
let sigwinch = 28

let stream fd ~stdin ~stdout ~size =
  match Terminal.make_raw stdin with
  | exception Unix.Unix_error (e, _, _) ->
      (try Unix.close fd with Unix.Unix_error _ -> ());
      Error
        (Pty_host.Protocol
           ("cannot set the terminal raw: " ^ Unix.error_message e))
  | saved ->
      let wake_read, wake_write = Unix.pipe ~cloexec:true () in
      let notify code _ =
        try ignore (Unix.write_substring wake_write code 0 1)
        with Unix.Unix_error _ -> ()
      in
      let install signal code =
        try Sys.set_signal signal (Sys.Signal_handle (notify code))
        with Invalid_argument _ -> ()
      in
      install sigwinch "w";
      install Sys.sighup "t";
      install Sys.sigterm "t";
      install Sys.sigint "i";
      let frames = Frame_buffer.create () in
      let chunk = Bytes.create 65536 in
      let outcome = ref None in
      let stdin_open = ref true in
      let host_writable = ref true in
      let finish o = if !outcome = None then outcome := Some o in
      let send kind payload =
        if !host_writable then
          match
            Pty_host.write_all fd
              (Mesh_wire.encode { kind = Pty_host.kind_to_char kind; payload })
          with
          | Ok () -> ()
          | Error _ -> host_writable := false
      in
      let rec read_retry descriptor =
        match Unix.read descriptor chunk 0 (Bytes.length chunk) with
        | n -> Ok n
        | exception Unix.Unix_error (Unix.EINTR, _, _) -> read_retry descriptor
        | exception Unix.Unix_error (e, _, _) -> Error e
      in
      let rec drain_frames () =
        match Frame_buffer.next frames with
        | Frame_buffer.Need_more -> ()
        | Oversize _ -> finish Host_lost
        | Frame (kind, payload) -> (
            match kind with
            | Pty_host.Data -> (
                match Pty_host.write_all stdout payload with
                | Ok () -> drain_frames ()
                | Error _ -> finish Detached)
            | End -> finish Detached
            | Control | Resize | Other _ -> drain_frames ())
      in
      let on_wake () =
        match read_retry wake_read with
        | Ok n ->
            for i = 0 to n - 1 do
              match Bytes.get chunk i with
              | 'w' ->
                  let rows, cols = size () in
                  send Pty_host.Resize
                    (Py_json.dumps
                       (`Assoc [ ("rows", `Int rows); ("cols", `Int cols) ]))
              | 't' -> finish Detached
              | 'i' -> finish Interrupted
              | _ -> ()
            done
        | Error _ -> ()
      in
      let on_input () =
        match read_retry stdin with
        | Ok 0 | Error _ ->
            stdin_open := false;
            finish Detached
        | Ok n -> send Pty_host.Data (Bytes.sub_string chunk 0 n)
      in
      let on_host () =
        match read_retry fd with
        | Ok 0 | Error _ -> finish Host_lost
        | Ok n ->
            Frame_buffer.add frames (Bytes.sub_string chunk 0 n);
            drain_frames ()
      in
      while !outcome = None do
        let watched =
          (if !stdin_open then [ stdin ] else []) @ [ fd; wake_read ]
        in
        match Unix.select watched [] [] (-1.) with
        | readable, _, _ ->
            if List.mem wake_read readable then on_wake ();
            if !outcome = None && List.mem fd readable then on_host ();
            if !outcome = None && !stdin_open && List.mem stdin readable then
              on_input ()
        | exception Unix.Unix_error (Unix.EINTR, _, _) -> ()
      done;
      (try
         ignore
           (Unix.write_substring stdout Attach_text.reset_modes 0
              (String.length Attach_text.reset_modes))
       with Unix.Unix_error _ -> ());
      (try Terminal.restore stdin saved with Unix.Unix_error _ -> ());
      (try Unix.close fd with Unix.Unix_error _ -> ());
      Ok (Option.value !outcome ~default:Detached)
