(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module type PTY = sig
  type conn

  val connect : sw:Eio.Switch.t -> (conn, [ `Host_unreachable ]) result
  val send : conn -> Mesh_wire.frame -> (unit, [ `Closed ]) result
  val recv : conn -> (Mesh_wire.frame, [ `Closed ]) result
  val close : conn -> unit
end

let unix_pty ~net path : (module PTY) =
  (module struct
    type conn = [ `Generic | `Unix ] Eio.Net.stream_socket_ty Eio.Resource.t

    let connect ~sw =
      match Eio.Net.connect ~sw net (`Unix path) with
      | conn -> Ok conn
      | exception Eio.Io _ -> Error `Host_unreachable

    let send conn frame =
      match Eio.Flow.copy_string (Mesh_wire.encode frame) conn with
      | () -> Ok ()
      | exception Eio.Io _ -> Error `Closed

    let recv conn =
      match Mesh_pty_support.Mesh_pty_protocol.read_frame conn with
      | frame -> Ok frame
      | exception (End_of_file | Eio.Io _) -> Error `Closed

    let close conn =
      try Eio.Flow.close conn with Eio.Io _ | Invalid_argument _ -> ()
  end)

type attach_error = Host_unreachable | Refused | Timeout | V2_refused
type revocation = Logout | Restart

module type ADMISSION = sig
  type credential
  type proof

  val recheck : credential -> (proof, [ `Revoked ]) result
end

module Make (Pty : PTY) (Admission : ADMISSION) = struct
  type attaching = |
  type attached = |
  type replaying = |
  type live = |
  type closing = |

  (* the host connection, closed once *)
  type host = { conn : Pty.conn; mutable closed : bool }

  let close_host h =
    if not h.closed then (
      h.closed <- true;
      Pty.close h.conn)

  type _ t =
    | Attaching : {
        target : Term_attach.Target.t;
        negotiation : Term_negotiation.t;
      }
        -> attaching t
    | Attached : { host : host; binding : Term_attach.binding } -> attached t
    | Replaying : {
        host : host;
        binding : Term_attach.binding;
        ws : Ws_conn.t;
      }
        -> replaying t
    | Live : {
        host : host;
        binding : Term_attach.binding;
        ws : Ws_conn.t;
        revoked : revocation Eio.Promise.t;
        unregister : unit -> unit;
      }
        -> live t
    | Closing : { host : host; code : Ws_close.t } -> closing t

  let start target negotiation = Attaching { target; negotiation }

  (* One request and its reply on a fresh connection (ptyhost.request). *)
  let listing ~sw ~clock ~timeout =
    match Pty.connect ~sw with
    | Error `Host_unreachable -> None
    | Ok conn -> (
        Fun.protect ~finally:(fun () -> Pty.close conn) @@ fun () ->
        match
          Eio.Time.with_timeout clock timeout (fun () ->
              match
                Pty.send conn
                  { kind = 'C'; payload = Term_attach.listing_request }
              with
              | Error `Closed -> Ok None
              | Ok () -> (
                  match Pty.recv conn with
                  | Ok { kind = 'C'; payload } -> Ok (Some payload)
                  | Ok _ | Error `Closed -> Ok None))
        with
        | Ok r -> r
        | Error `Timeout -> None)

  let attach ~sw ~clock ~timeout (Attaching { target; negotiation }) =
    let watch =
      Term_attach.needs_listing negotiation
      &&
      match negotiation.created with
      | None -> false
      | Some created -> (
          match listing ~sw ~clock ~timeout with
          | Some payload ->
              Term_attach.conditional_input_supported target created payload
          | None -> false)
    in
    match Pty.connect ~sw with
    | Error `Host_unreachable -> Error Host_unreachable
    | Ok conn ->
        let host = { conn; closed = false } in
        let request = Term_attach.request target ~watch negotiation in
        let handshake () =
          match Pty.send conn { kind = 'C'; payload = request } with
          | Error `Closed -> Error Refused
          | Ok () -> (
              match Pty.recv conn with
              | Error `Closed -> Error Refused
              | Ok frame -> (
                  match Term_attach.reply frame with
                  | Error `Refused -> Error Refused
                  | Ok reply -> (
                      match
                        Term_attach.resolve target ~watch negotiation reply
                      with
                      | Ok binding -> Ok (Attached { host; binding })
                      | Error `V2_refused -> Error V2_refused)))
        in
        let result =
          match
            Eio.Time.with_timeout clock timeout (fun () -> Ok (handshake ()))
          with
          | Ok r -> r
          | Error `Timeout -> Error Timeout
        in
        (match result with Ok _ -> () | Error _ -> close_host host);
        result

  let release (Attached { host; _ }) = close_host host
  let upgrade (Attached { host; binding }) ws = Replaying { host; binding; ws }

  (* the re-check and the registration follow each other with nothing between
     them that yields *)
  let admit credential ~register (Replaying { host; binding; ws }) =
    match Admission.recheck credential with
    | Error `Revoked -> Error (Closing { host; code = Policy_logout })
    | Ok proof ->
        let revoked, unregister = register proof in
        Ok (Live { host; binding; ws; revoked; unregister })

  (* [Error code]: the connection is ending, or the text is not UTF-8 (a
     host string is refused by [Term_json.decode] when it is not, so this
     fails closed on what should not happen) *)
  let send_text ws text =
    match Ws_frame.Out.text text with
    | Ok frame -> (
        match Ws_conn.send ws frame with
        | Ok () -> Ok ()
        | Error _ -> Error Ws_close.Normal)
    | Error `Invalid_utf8 -> Error Ws_close.Internal_error

  let relay ~wake (Live { host; binding; ws; revoked; unregister }) =
    let downstream () =
      let rec frames () =
        match Pty.recv host.conn with
        | Error `Closed -> Ws_close.Normal
        | Ok frame -> (
            match Term_relay.downstream binding frame with
            | Binary data -> (
                match Ws_conn.send ws (Ws_frame.Out.binary data) with
                | Ok () -> frames ()
                | Error _ -> Normal)
            | Text text -> (
                match send_text ws text with
                | Ok () -> frames ()
                | Error code -> code)
            | Skip -> frames ()
            | End -> Normal)
      in
      let rec preamble = function
        | [] -> frames ()
        | text :: rest -> (
            match send_text ws text with
            | Ok () -> preamble rest
            | Error code -> code)
      in
      preamble (Term_attach.preamble binding)
    in
    let apply (u : Term_relay.upstream) k =
      if u.wake then wake ();
      let to_host =
        match u.forward with
        | None -> Ok ()
        | Some frame -> Pty.send host.conn frame
      in
      match to_host with
      | Error `Closed -> Ws_close.Normal
      | Ok () -> (
          match u.reply with
          | None -> k ()
          | Some text -> (
              match send_text ws text with Ok () -> k () | Error code -> code))
    in
    let upstream () =
      let rec loop () =
        match Ws_conn.receive ws with
        | Ok (Binary data) -> apply (Term_relay.binary binding data) loop
        | Ok (Text text) -> apply (Term_relay.text binding text) loop
        | Error _ -> Ws_close.Normal
      in
      loop ()
    in
    let on_revoke () =
      match Eio.Promise.await revoked with
      | Logout -> Ws_close.Policy_logout
      | Restart -> Ws_close.Restart
    in
    let code =
      Fun.protect ~finally:unregister (fun () ->
          Eio.Fiber.any [ downstream; upstream; on_revoke ])
    in
    Closing { host; code }

  let finish (Closing { host; code }) =
    close_host host;
    code

  let app attached run ws =
    Fun.protect
      ~finally:(fun () -> release attached)
      (fun () -> finish (run (upgrade attached ws)))
end
