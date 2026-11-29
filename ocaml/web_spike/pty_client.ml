(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Web_types

module type TRANSPORT = sig
  type conn

  val connect : sw:Eio.Switch.t -> (conn, [ `Host_unreachable ]) result
  val send : conn -> Mesh_wire.frame -> (unit, [ `Closed ]) result
  val recv : conn -> (Mesh_wire.frame, [ `Closed ]) result
  val close : conn -> unit
end

type attach_error =
  [ `Host_unreachable | `Refused | `Timeout | `Malformed_reply ]

type event = Output of string | Exited | Gone | Ignored

module type CLIENT = sig
  type attached

  val attach :
    sw:Eio.Switch.t ->
    timeout:Eio.Time.Timeout.t ->
    Session_name.t ->
    Geometry.t ->
    (attached, attach_error) result

  val next : attached -> event
  val input : attached -> string -> (unit, [ `Gone ]) result
  val detach : attached -> unit
end

module Make (T : TRANSPORT) = struct
  type attached = T.conn

  let request name (g : Geometry.t) =
    Yojson.Basic.to_string
      (`Assoc
         [
           ("op", `String "attach");
           ("name", `String (Session_name.to_string name));
           ("rows", `Int g.rows);
           ("cols", `Int g.cols);
         ])

  (* The reply is decoded here and nowhere else. *)
  let accepted (frame : Mesh_wire.frame) =
    match frame.kind with
    | 'C' -> (
        match Yojson.Basic.from_string frame.payload with
        | `Assoc fields ->
            if
              List.assoc_opt "ok" fields = Some (`Bool true)
              && not (List.mem_assoc "outcome" fields)
            then Ok ()
            else Error `Refused
        | _ -> Error `Malformed_reply
        | exception Yojson.Json_error _ -> Error `Malformed_reply)
    | _ -> Error `Malformed_reply

  let handshake conn name geometry =
    match T.send conn { kind = 'C'; payload = request name geometry } with
    | Error `Closed -> Error `Refused
    | Ok () -> (
        match T.recv conn with
        | Ok frame -> accepted frame
        | Error `Closed -> Error `Refused)

  let attach ~sw ~timeout name geometry =
    match T.connect ~sw with
    | Error `Host_unreachable -> Error `Host_unreachable
    | Ok conn ->
        let result =
          match
            Eio.Time.Timeout.run timeout (fun () ->
                Ok (handshake conn name geometry))
          with
          | Ok r -> r
          | Error `Timeout -> Error `Timeout
        in
        (match result with Ok () -> () | Error _ -> T.close conn);
        Result.map (fun () -> conn) result

  let next conn =
    match T.recv conn with
    | Ok { kind = 'D'; payload } -> Output payload
    | Ok { kind = 'X'; _ } -> Exited
    | Ok _ -> Ignored
    | Error `Closed -> Gone

  let input conn data =
    match T.send conn { kind = 'D'; payload = data } with
    | Ok () -> Ok ()
    | Error `Closed -> Error `Gone

  let detach = T.close
end

let unix_transport ~net path : (module TRANSPORT) =
  (module struct
    type conn = [ `Generic | `Unix ] Eio.Net.stream_socket_ty Eio.Resource.t

    let connect ~sw =
      match Eio.Net.connect ~sw net (`Unix (Socket_path.to_string path)) with
      | conn -> Ok conn
      | exception Eio.Io _ -> Error `Host_unreachable

    let send conn frame =
      match Eio.Flow.copy_string (Mesh_wire.encode frame) conn with
      | () -> Ok ()
      | exception Eio.Io _ -> Error `Closed

    (* Mesh_pty_protocol.read_frame checks the declared length against the
       kind's bound before reading the body, and ends the stream (End_of_file)
       on an oversized frame. *)
    let recv conn =
      match Mesh_pty_support.Mesh_pty_protocol.read_frame conn with
      | frame -> Ok frame
      | exception (End_of_file | Eio.Io _) -> Error `Closed

    let close conn =
      try Eio.Flow.close conn with Eio.Io _ | Invalid_argument _ -> ()
  end)
