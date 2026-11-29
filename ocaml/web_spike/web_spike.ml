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
  | Bad_terminal_request of Term_negotiation.refusal
  | Terminal_unavailable of Term_session.attach_error
  | Route_not_found

let status_of_error = function
  | Unauthorized -> `Unauthorized
  | Login_required -> `Found
  | Foreign_origin | Invalid_session_name -> `Forbidden
  | Bad_terminal_request _ -> `Bad_request
  | Terminal_unavailable (Host_unreachable | Refused | Timeout | V2_refused)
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
  | Bad_terminal_request refusal ->
      respond status (Term_negotiation.refusal_text refusal)
  | Unauthorized | Foreign_origin | Invalid_session_name
  | Terminal_unavailable _ | Route_not_found ->
      respond status
        (Printf.sprintf "%d: %s"
           (Http.Status.to_int status)
           (Http.Status.reason_phrase_of_code (Http.Status.to_int status)))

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

module Make (Pty : Term_session.PTY) = struct
  type t = {
    clock : float Eio.Time.clock_ty Eio.Resource.t;
    attach_timeout : float;
    ws_config : Ws_conn.config;
    token : Master_token.t;
    mutable generation : Cookie_generation.t;
    sockets : (int, Term_session.revocation Eio.Promise.u) Hashtbl.t;
    mutable next_socket : int;
  }

  let create ~clock ~attach_timeout ?(ws_config = Ws_conn.default_config) ~token
      () =
    {
      clock :> float Eio.Time.clock_ty Eio.Resource.t;
      attach_timeout;
      ws_config;
      token;
      generation = Cookie_generation.initial;
      sockets = Hashtbl.create 8;
      next_socket = 0;
    }

  let generation t = t.generation
  let live_sockets t = Hashtbl.length t.sockets

  let revoke_all t why =
    let revoked = Hashtbl.fold (fun _ u acc -> u :: acc) t.sockets [] in
    Hashtbl.reset t.sockets;
    List.iter (fun u -> Eio.Promise.resolve u why) revoked

  let logout_all t =
    t.generation <- Cookie_generation.next t.generation;
    revoke_all t Term_session.Logout

  let close_sockets t = revoke_all t Term_session.Restart

  (* Registration for logout-all; does not yield. *)
  let register t () =
    let id = t.next_socket in
    t.next_socket <- id + 1;
    let revoked, resolver = Eio.Promise.create () in
    Hashtbl.replace t.sockets id resolver;
    (revoked, fun () -> Hashtbl.remove t.sockets id)

  (* ------------------------------------------------------------ terminal session *)

  module Session = Term_session.Make (Pty)

  let ( let* ) = Result.bind

  (* ws_term: name and Origin (403), the query and the upgrade (400), the
     attachment (404), then the 101; after it, the authentication again and
     the registration for logout-all, then the relay. *)
  let terminal t ~sw connection raw_name (req : Web_auth.owner Web_auth.request)
      : reply =
    let* name =
      match Session_name.of_string raw_name with
      | Ok name when Web_auth.same_origin req -> Ok name
      | Ok _ | Error `Invalid_session_name -> Error Invalid_session_name
    in
    let http = Web_auth.http req in
    let query = Term_query.of_target (Http.Request.resource http) in
    let upgrade =
      Ws_handshake.check ~meth:(Http.Request.meth http)
        ~version:(Http.Request.version http)
        (Web_auth.headers req)
    in
    let* key, negotiation =
      Term_negotiation.negotiate query ~upgrade
      |> Result.map_error (fun r -> Bad_terminal_request r)
    in
    let geometry =
      Geometry.of_query
        ~rows:(Term_query.first query "rows")
        ~cols:(Term_query.first query "cols")
    in
    let* target =
      (* the same checks as Session_name and Geometry: cannot fail *)
      Term_attach.Target.make
        ~name:(Session_name.to_string name)
        ~rows:geometry.rows ~cols:geometry.cols
      |> Result.map_error (fun (`Invalid_name | `Invalid_geometry) ->
          Invalid_session_name)
    in
    let* attached =
      Session.attach ~sw ~clock:t.clock ~timeout:t.attach_timeout
        (Session.start target negotiation)
      |> Result.map_error (fun e -> Terminal_unavailable e)
    in
    Ok
      (Ws_http.websocket ~clock:t.clock t.ws_config connection key (fun ws ->
           (* the attachment is released whatever ends the socket, including
              the cancellation of this function by the connection *)
           Fun.protect
             ~finally:(fun () -> Session.release attached)
             (fun () ->
               let replaying = Session.upgrade attached ws in
               let still_authenticated =
                 Web_auth.still_owner t.token t.generation req
               in
               let closing =
                 match
                   Session.admit ~still_authenticated ~register:(register t)
                     replaying
                 with
                 | Ok live -> Session.relay ~wake:ignore live
                 | Error closing -> closing
               in
               Session.finish closing)))

  let handler t ~sw connection : route -> handler = function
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
    | Terminal name -> Owner (terminal t ~sw connection name)

  let refused_credential path =
    match String.split_on_char '/' path with
    | "" :: ("api" | "ws") :: _ -> Unauthorized
    | _ -> Login_required

  (* auth_mw: the class's credential, then Origin on a request that changes
     state, then the handler. HEAD is authorised as GET. *)
  let dispatch t ~sw connection req : reply =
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
        match handler t ~sw connection route with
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

  (* Ws_http.run: cohttp-eio's loop with a handle on each connection, so the
     terminal socket ends its own connection (no exception needed). *)
  let serve t socket =
    Ws_http.run socket
      ~on_error:(fun e ->
        Printf.eprintf "web-spike: %s\n%!" (Printexc.to_string e))
      (fun connection ((sw, _peer), _id) req _body ->
        match dispatch t ~sw connection req with
        | Ok action -> action
        | Error e -> error_response e)
end
