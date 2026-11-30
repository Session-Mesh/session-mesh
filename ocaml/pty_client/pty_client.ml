(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module type TRANSPORT = sig
  include Term_session.PTY

  val shutdown_send : conn -> unit
end

let unix ~net path : (module TRANSPORT) =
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

    let shutdown_send conn =
      try Eio.Flow.shutdown conn `Send with Eio.Io _ | Invalid_argument _ -> ()
  end)

let request_timeout = 5.
let stop_agent_timeout = 15.

let reply_limits =
  {
    Mesh_jsonl_value.max_bytes = Mesh_wire.max_small_frame;
    max_depth = 512;
    invalid_utf8 = Mesh_jsonl_value.Reject;
  }

let bom = "\xef\xbb\xbf"

let decode_reply payload =
  let payload =
    if String.starts_with ~prefix:bom payload then
      String.sub payload 3 (String.length payload - 3)
    else payload
  in
  match Mesh_jsonl_value.decode reply_limits payload with
  | Ok reply -> Ok reply
  | Error (Mesh_jsonl_value.Too_large | Too_deep | Invalid _) ->
      Error Pty_error.Bad_reply

let judge reply =
  match Pty_value.member "error" reply with
  | Some error when Pty_value.truthy error -> (
      match error with
      | `String text -> Error (Pty_error.Refused text)
      | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ ->
          Error Pty_error.Refused_not_text)
  | Some _ | None -> Ok reply

type input_error =
  | Input_transport of Pty_error.transport
  | Input_refused of Yojson.Safe.t option
  | Input_not_object

let input_error_status = function
  | Input_transport _ | Input_refused _ -> 503
  | Input_not_object -> 500

(* Python's str() of the LookupError's argument. *)
let python_str = function
  | None | Some `Null -> "None"
  | Some (`String s) -> s
  | Some (`Bool true) -> "True"
  | Some (`Bool false) -> "False"
  | Some ((`Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _) as v) ->
      Py_json.dumps v

let input_error_text = function
  | Input_transport Pty_error.Timed_out -> "Session unreachable: "
  | Input_transport ((Pty_error.Not_sent | Bad_reply | Closed) as t) ->
      "Session unreachable: " ^ Pty_error.transport_name t
  | Input_refused error -> "Session unreachable: " ^ python_str error
  | Input_not_object -> Pty_error.text (Pty_error.Unexpected_reply "")

let control payload = { Mesh_wire.kind = 'C'; payload }

module Make (T : TRANSPORT) = struct
  let ( let* ) = Result.bind

  (* One frame out, without raising: a payload over its bound is refused by
     the host, which closes (Python sends it and sees the close). *)
  let send conn frame =
    match T.send conn frame with
    | Ok () -> Ok ()
    | Error `Closed -> Error Pty_error.Closed
    | exception Invalid_argument _ -> Error Pty_error.Closed

  let recv_control conn =
    match T.recv conn with
    | Ok { Mesh_wire.kind = 'C'; payload } -> decode_reply payload
    | Ok _ -> Error Pty_error.Bad_reply
    | Error `Closed -> Error Pty_error.Closed

  let bounded ~clock timeout run =
    match Eio.Time.with_timeout clock timeout (fun () -> Ok (run ())) with
    | Ok result -> result
    | Error `Timeout -> Error Pty_error.Timed_out

  let exchange ~clock ~timeout payload =
    bounded ~clock timeout @@ fun () ->
    Eio.Switch.run @@ fun sw ->
    match T.connect ~sw with
    | Error `Host_unreachable -> Error Pty_error.Not_sent
    | Ok conn ->
        Fun.protect ~finally:(fun () -> T.close conn) @@ fun () ->
        let* () = send conn (control payload) in
        recv_control conn

  let request_json ~clock ?(timeout = request_timeout) request =
    exchange ~clock ~timeout (Py_json.dumps request)

  let default_timeout : type a. a Pty_op.t -> float = function
    | Pty_op.Stop_agent_if _ -> stop_agent_timeout
    | Pty_op.List | Pty_op.List_bound | Pty_op.New _ | Pty_op.Kill_if _
    | Pty_op.Start_if _ | Pty_op.Cancel_submit _ | Pty_op.Notify_if _
    | Pty_op.Switch_input_acquire _ | Pty_op.Switch_input_release _
    | Pty_op.Processes _ | Pty_op.Update_notice | Pty_op.Update_notes ->
        request_timeout

  (* [update_notice] and [update_notes] call [ptyhost.request] directly. *)
  let judged : type a. a Pty_op.t -> bool = function
    | Pty_op.Update_notice | Pty_op.Update_notes -> false
    | Pty_op.List | Pty_op.List_bound | Pty_op.New _ | Pty_op.Kill_if _
    | Pty_op.Start_if _ | Pty_op.Stop_agent_if _ | Pty_op.Cancel_submit _
    | Pty_op.Notify_if _ | Pty_op.Switch_input_acquire _
    | Pty_op.Switch_input_release _ | Pty_op.Processes _ ->
        true

  let call ~clock ?timeout op =
    let timeout = Option.value timeout ~default:(default_timeout op) in
    match exchange ~clock ~timeout (Pty_op.encode op) with
    | Error t -> Error (Pty_error.Transport t)
    | Ok reply -> (
        let* reply = if judged op then judge reply else Ok reply in
        match Pty_op.decode op reply with
        | Ok answer -> Ok answer
        | Error expected -> Error (Pty_error.Unexpected_reply expected))

  let rec drain conn =
    match T.recv conn with Ok _ -> drain conn | Error `Closed -> ()

  let type_into ~clock name data =
    let attach =
      Py_json.dumps
        (`Assoc
           [
             ("op", `String "attach");
             ("name", `String (Pty_value.Name.to_string name));
           ])
    in
    let transport r = Result.map_error (fun t -> Input_transport t) r in
    let run () =
      Eio.Switch.run @@ fun sw ->
      match T.connect ~sw with
      | Error `Host_unreachable -> Error (Input_transport Pty_error.Not_sent)
      | Ok conn -> (
          Fun.protect ~finally:(fun () -> T.close conn) @@ fun () ->
          let* () = transport (send conn (control attach)) in
          let* reply = transport (recv_control conn) in
          match reply with
          | `Assoc _ when Pty_value.truthy
                            (Option.value ~default:`Null
                               (Pty_value.member "ok" reply)) ->
              let* () =
                transport (send conn { Mesh_wire.kind = 'D'; payload = data })
              in
              T.shutdown_send conn;
              drain conn;
              Ok ()
          | `Assoc _ -> Error (Input_refused (Pty_value.member "error" reply))
          | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _
          | `List _ ->
              Error Input_not_object)
    in
    match Eio.Time.with_timeout clock request_timeout (fun () -> Ok (run ())) with
    | Ok result -> result
    | Error `Timeout -> Error (Input_transport Pty_error.Timed_out)
end
