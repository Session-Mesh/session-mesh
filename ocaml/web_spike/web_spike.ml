(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Web_types

type http_error =
  | Unauthorized
  | Login_required
  | Foreign_origin
  | Invalid_session_name
  | Websocket_expected
  | Terminal_unavailable of Pty_client.attach_error
  | Route_not_found

let status_of_error = function
  | Unauthorized -> `Unauthorized
  | Login_required -> `Found
  | Foreign_origin | Invalid_session_name -> `Forbidden
  | Websocket_expected -> `Bad_request
  | Terminal_unavailable
      (`Host_unreachable | `Refused | `Timeout | `Malformed_reply)
  | Route_not_found ->
      `Not_found

let respond ?(headers = []) status body : Cohttp_eio.Server.response_action =
  `Response
    (Cohttp_eio.Server.respond_string
       ~headers:(Http.Header.of_list headers)
       ~status ~body ())

(* The one place a refusal becomes a response; bodies as aiohttp's. *)
let error_response error =
  let status = status_of_error error in
  match error with
  | Login_required -> respond status "" ~headers:[ ("location", "/login") ]
  | Websocket_expected -> respond status "WebSocket expected"
  | Unauthorized | Foreign_origin | Invalid_session_name
  | Terminal_unavailable _ | Route_not_found ->
      respond status
        (Printf.sprintf "%d: %s"
           (Http.Status.to_int status)
           (Http.Status.reason_phrase_of_code (Http.Status.to_int status)))

(* aiohttp's max_msg_size for the terminal socket. *)
let max_message = 4 * 1024 * 1024

(* ---------------------------------------------------------------- routes *)

type route =
  | Login
  | Index
  | Ping
  | Logout_all
  | Agent_self
  | Terminal of string  (** raw name, checked by the handler as ws_term does *)

let classify meth path =
  match (meth, String.split_on_char '/' path) with
  | `GET, [ ""; "login" ] -> Some Login
  | `GET, [ ""; "" ] -> Some Index
  | `GET, [ ""; "api"; "ping" ] -> Some Ping
  | `POST, [ ""; "api"; "logout-all" ] -> Some Logout_all
  | `GET, [ ""; "api"; "agent"; "@self" ] -> Some Agent_self
  | `GET, [ ""; "ws"; name ] -> Some (Terminal name)
  | _ -> None

type reply = (Cohttp_eio.Server.response_action, http_error) result

type handler =
  | Public of (Web_auth.unauthenticated Web_auth.request -> reply)
  | Owner of (Web_auth.owner Web_auth.request -> reply)
  | Agent of (Web_auth.agent Web_auth.request -> reply)

let has_token value token =
  String.split_on_char ',' value
  |> List.exists (fun v -> String.lowercase_ascii (String.trim v) = token)

let upgrade_key headers =
  let get = Http.Header.get headers in
  match
    ( get "upgrade",
      get "connection",
      get "sec-websocket-version",
      get "sec-websocket-key" )
  with
  | Some up, Some conn, Some "13", Some key
    when has_token up "websocket" && has_token conn "upgrade" ->
      Ws_frame.Client_key.of_header key
      |> Result.map_error (fun `Invalid_key -> Websocket_expected)
  | _ -> Error Websocket_expected

module Make (Pty : Pty_client.CLIENT) = struct
  type t = {
    attach_timeout : Eio.Time.Timeout.t;
    token : Master_token.t;
    mutable generation : Cookie_generation.t;
    sockets : (int, unit Eio.Promise.u) Hashtbl.t;
    mutable next_socket : int;
  }

  let create ~attach_timeout ~token =
    {
      attach_timeout;
      token;
      generation = Cookie_generation.initial;
      sockets = Hashtbl.create 8;
      next_socket = 0;
    }

  let generation t = t.generation
  let live_sockets t = Hashtbl.length t.sockets

  let logout_all t =
    t.generation <- Cookie_generation.next t.generation;
    let revoked = Hashtbl.fold (fun _ u acc -> u :: acc) t.sockets [] in
    Hashtbl.reset t.sockets;
    List.iter (fun u -> Eio.Promise.resolve u ()) revoked

  (* ------------------------------------------------------------ terminal session *)

  type server = t

  (** The terminal WebSocket as a state machine. The signature is sealed: a
      session is built only by [start] and moved only by the transitions, each
      taking the one state it is legal from, so relaying before the attachment,
      or relaying a socket that was not re-checked and registered for logout-all
      after the upgrade, does not typecheck. *)
  module Session : sig
    type attaching
    type attached
    type replaying
    type live
    type closing
    type _ t

    val start : Session_name.t -> Geometry.t -> attaching t

    val attach :
      sw:Eio.Switch.t ->
      timeout:Eio.Time.Timeout.t ->
      attaching t ->
      (attached t, Pty_client.attach_error) result

    val release : attached t -> unit
    (** Detach from the PTY host; idempotent, also after [close]. *)

    val upgrade : attached t -> Eio.Buf_read.t -> Eio.Buf_write.t -> replaying t

    val admit :
      server -> still_owner:bool -> replaying t -> (live t, closing t) result

    val relay : server -> live t -> closing t
    val close : closing t -> unit
  end = struct
    type attaching = |
    type attached = |
    type replaying = |
    type live = |
    type closing = |

    type out = {
      oc : Eio.Buf_write.t;
      lock : Eio.Mutex.t;
      mutable broken : bool;
          (** a write failed or was interrupted: nothing more is sent, not even
              a close frame, since the stream may hold half a frame *)
    }

    type _ t =
      | Attaching : {
          name : Session_name.t;
          geometry : Geometry.t;
        }
          -> attaching t
      | Attached : { pty : Pty.attached } -> attached t  (** before the 101 *)
      | Replaying : {
          pty : Pty.attached;
          ic : Eio.Buf_read.t;
          out : out;
        }
          -> replaying t
          (** after the 101, not yet registered for logout: may only send *)
      | Live : {
          pty : Pty.attached;
          ic : Eio.Buf_read.t;
          out : out;
          revoked : unit Eio.Promise.t;
          id : int;
        }
          -> live t
      | Closing : {
          pty : Pty.attached;
          out : out;
          code : Close_code.t;
        }
          -> closing t

    (* One frame at a time, flushed: a browser that does not read blocks this
       fiber, hence the reading of the PTY host, hence the host itself. *)
    let send out frame =
      if not out.broken then
        (* use_ro: an exception (cancellation included) unlocks the mutex
           instead of poisoning it; [broken] records the damage. *)
        try
          Eio.Mutex.use_ro out.lock (fun () ->
              if not out.broken then (
                Eio.Buf_write.string out.oc frame;
                Eio.Buf_write.flush out.oc))
        with
        | Eio.Cancel.Cancelled _ as e ->
            out.broken <- true;
            raise e
        | _ -> out.broken <- true

    let start name geometry = Attaching { name; geometry }

    let attach ~sw ~timeout (Attaching { name; geometry }) =
      Pty.attach ~sw ~timeout name geometry
      |> Result.map (fun pty -> Attached { pty })

    let release (Attached { pty }) = Pty.detach pty

    let upgrade (Attached { pty }) ic oc =
      Eio.Buf_write.flush oc;
      Replaying
        { pty; ic; out = { oc; lock = Eio.Mutex.create (); broken = false } }

    (* Logout-all may have raised the generation while the attachment or the
       upgrade was awaited: check again, then register without yielding. *)
    let admit (server : server) ~still_owner (Replaying { pty; ic; out }) =
      if not still_owner then Error (Closing { pty; out; code = Policy_logout })
      else begin
        let id = server.next_socket in
        server.next_socket <- id + 1;
        let revoked, resolver = Eio.Promise.create () in
        Hashtbl.replace server.sockets id resolver;
        Ok (Live { pty; ic; out; revoked; id })
      end

    let relay (server : server) (Live { pty; ic; out; revoked; id }) =
      let downstream () =
        let rec loop () =
          match Pty.next pty with
          | Output data ->
              send out (Ws_frame.encode_frame Binary_frame data);
              loop ()
          | Ignored -> loop ()
          | Exited | Gone -> Close_code.Normal
        in
        loop ()
      in
      let upstream () =
        let rec loop () =
          match Ws_frame.read_message ~max_message ic with
          | Ok (Binary data) -> (
              match Pty.input pty data with
              | Ok () -> loop ()
              | Error `Gone -> Close_code.Normal)
          | Ok (Text _) ->
              loop () (* resize and lease controls: not in the spike *)
          | Ok (Ping p) ->
              send out (Ws_frame.encode_frame Pong_frame p);
              loop ()
          | Ok (Pong _) -> loop ()
          | Ok Close | Error `End_of_input -> Close_code.Normal
          | Error (`Violation code) -> code
          | exception Eio.Io _ -> Close_code.Normal
        in
        loop ()
      in
      let on_revoke () =
        Eio.Promise.await revoked;
        Close_code.Policy_logout
      in
      let code =
        Fun.protect
          ~finally:(fun () -> Hashtbl.remove server.sockets id)
          (fun () -> Eio.Fiber.any [ downstream; upstream; on_revoke ])
      in
      Closing { pty; out; code }

    let close (Closing { pty; out; code }) =
      Fun.protect
        ~finally:(fun () -> Pty.detach pty)
        (fun () -> send out (Ws_frame.encode_close code))
  end

  exception Websocket_finished

  let ( let* ) = Result.bind

  let terminal t ~sw raw_name (req : Web_auth.owner Web_auth.request) : reply =
    let* name =
      match Session_name.of_string raw_name with
      | Ok name when Web_auth.same_origin req -> Ok name
      | Ok _ | Error `Invalid_session_name -> Error Invalid_session_name
    in
    let* key = upgrade_key (Web_auth.headers req) in
    let uri = Uri.of_string (Http.Request.resource (Web_auth.http req)) in
    let geometry =
      Geometry.of_query
        ~rows:(Uri.get_query_param uri "rows")
        ~cols:(Uri.get_query_param uri "cols")
    in
    let* attached =
      Session.attach ~sw ~timeout:t.attach_timeout (Session.start name geometry)
      |> Result.map_error (fun e -> Terminal_unavailable e)
    in
    let response =
      Http.Response.make ~status:`Switching_protocols
        ~headers:
          (Http.Header.of_list
             [
               ("upgrade", "websocket");
               ("connection", "Upgrade");
               ("sec-websocket-accept", Ws_frame.Client_key.accept key);
             ])
        ()
    in
    Ok
      (`Expert
         ( response,
           fun ic oc ->
             (* Whatever happens (a failed flush, cancellation), the PTY
                attachment is released: [release] is idempotent. *)
             Fun.protect
               ~finally:(fun () -> Session.release attached)
               (fun () ->
                 let replaying = Session.upgrade attached ic oc in
                 let still_owner =
                   Web_auth.still_owner t.token t.generation req
                 in
                 match Session.admit t ~still_owner replaying with
                 | Ok live -> Session.close (Session.relay t live)
                 | Error closing -> Session.close closing);
             (* cohttp-eio would read another request on this connection: end
               it instead (see the spike notes). *)
             raise Websocket_finished ))

  let handler t ~sw : route -> handler = function
    | Login -> Public (fun _ -> Ok (respond `OK "login page"))
    | Index -> Owner (fun _ -> Ok (respond `OK "interface"))
    | Ping -> Owner (fun _ -> Ok (respond `OK {|{"ok": true}|}))
    | Logout_all ->
        Owner
          (fun _ ->
            logout_all t;
            Ok
              (respond `OK
                 (Printf.sprintf {|{"ok": true, "generation": %d}|}
                    (Cookie_generation.to_int t.generation))))
    | Agent_self ->
        Agent
          (fun req ->
            Ok
              (respond `OK
                 (Yojson.Basic.to_string
                    (`Assoc
                       [
                         ( "session",
                           `String
                             (Session_name.to_string
                                (Web_auth.agent_session req)) );
                       ]))))
    | Terminal name -> Owner (terminal t ~sw name)

  let refused_credential path =
    match String.split_on_char '/' path with
    | "" :: ("api" | "ws") :: _ -> Unauthorized
    | _ -> Login_required

  (* auth_mw: the class's credential, then Origin on a request that changes
     state, then the handler. HEAD is authorised as GET. *)
  let dispatch t ~sw req : reply =
    let meth = match Http.Request.meth req with `HEAD -> `GET | m -> m in
    let path = Uri.path (Uri.of_string (Http.Request.resource req)) in
    let unauthenticated = Web_auth.of_http req in
    let origin_checked checked =
      if meth = `GET || Web_auth.same_origin checked then Ok checked
      else Error Foreign_origin
    in
    match classify meth path with
    | None -> (
        match Web_auth.as_owner t.token t.generation unauthenticated with
        | Ok _ -> Error Route_not_found
        | Error `No_owner_credential -> Error (refused_credential path))
    | Some route -> (
        match handler t ~sw route with
        | Public h -> h unauthenticated
        | Owner h ->
            let* req =
              Web_auth.as_owner t.token t.generation unauthenticated
              |> Result.map_error (fun `No_owner_credential ->
                  refused_credential path)
            in
            let* req = origin_checked req in
            h req
        | Agent h ->
            let* req =
              Web_auth.as_agent t.token unauthenticated
              |> Result.map_error (fun `No_session_credential -> Unauthorized)
            in
            let* req = origin_checked req in
            h req)

  let serve t socket =
    let callback ((sw, _peer), _id) req _body =
      match dispatch t ~sw req with
      | Ok action -> action
      | Error e -> error_response e
    in
    let server = Cohttp_eio.Server.make_response_action ~callback () in
    Cohttp_eio.Server.run socket server ~on_error:(function
      | Websocket_finished -> ()
      | e -> Printf.eprintf "web-spike: %s\n%!" (Printexc.to_string e))
end
