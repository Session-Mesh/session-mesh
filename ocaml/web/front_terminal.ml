(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module type SESSION =
    module type of
      Term_session.Make
        (struct
          type conn = unit

          let connect ~sw:_ = Error `Host_unreachable
          let send () _ = Error `Closed
          let recv () = Error `Closed
          let close () = ()
        end)
        (Front_auth.Owner_admission)

type t = {
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  session : (module SESSION);
  ws_config : Ws_conn.config;
  auth : Front_auth.t;
  sockets : (int, Term_session.revocation Eio.Promise.u) Hashtbl.t;
  mutable next : int;
  wake : unit -> unit;
}

let create ~clock ~pty ?(ws_config = Ws_conn.default_config) ?(wake = ignore)
    auth =
  let module Pty = (val pty : Term_session.PTY) in
  let module Session = Term_session.Make (Pty) (Front_auth.Owner_admission) in
  {
    clock :> float Eio.Time.clock_ty Eio.Resource.t;
    session = (module Session : SESSION);
    ws_config;
    auth;
    sockets = Hashtbl.create 16;
    next = 0;
    wake;
  }

let live t = Hashtbl.length t.sockets

let revoke_all t why =
  let revoked = Hashtbl.fold (fun _ u acc -> u :: acc) t.sockets [] in
  Hashtbl.reset t.sockets;
  List.iter (fun u -> Eio.Promise.resolve u why) revoked

let generation_period = 1.0

let watch_generation t =
  let rec loop last =
    Eio.Time.sleep t.clock generation_period;
    let now = Front_auth.generation_mark t.auth in
    if not (Front_auth.same_generation last now) then
      revoke_all t Term_session.Logout;
    loop now
  in
  loop (Front_auth.generation_mark t.auth)

(* Does not yield: Term_session.admit calls it right after the re-check. *)
let register t (_ : Front_auth.Owner_admission.proof) =
  let id = t.next in
  t.next <- id + 1;
  let revoked, resolver = Eio.Promise.create () in
  Hashtbl.replace t.sockets id resolver;
  (revoked, fun () -> Hashtbl.remove t.sockets id)

(* Python's int() on ASCII text. *)
let python_int s =
  let s = String.trim s in
  let n = String.length s in
  let start = if n > 0 && (s.[0] = '+' || s.[0] = '-') then 1 else 0 in
  let digits = String.sub s start (n - start) in
  let ok =
    digits <> ""
    && digits.[0] <> '_'
    && digits.[String.length digits - 1] <> '_'
    && String.for_all (function '0' .. '9' | '_' -> true | _ -> false) digits
    &&
    let rec no_double i =
      i >= String.length digits - 1
      || ((not (digits.[i] = '_' && digits.[i + 1] = '_')) && no_double (i + 1))
    in
    no_double 0
  in
  if not ok then None
  else
    let plain = String.concat "" (String.split_on_char '_' digits) in
    (* leading zeroes do not make a value large *)
    let plain =
      let n = String.length plain in
      let rec first i =
        if i < n - 1 && plain.[i] = '0' then first (i + 1) else i
      in
      let start = first 0 in
      String.sub plain start (n - start)
    in
    (* a value too long for an int is clamped like a large one *)
    let value =
      if String.length plain > 18 then Some max_int else int_of_string_opt plain
    in
    Option.map (fun v -> if s.[0] = '-' then -v else v) value

let int_param value default =
  match Option.bind value python_int with
  | Some n -> max 2 (min 1000 n)
  | None -> default

let text_response status text =
  Ws_http.respond
    ~headers:
      (Http.Header.of_list [ ("Content-Type", "text/plain; charset=utf-8") ])
    ~status text

let refusal r =
  let response = Refusal.to_response r in
  Ws_http.respond
    ~headers:(Http.Header.of_list response.headers)
    ~status:(Http.Status.of_int response.status)
    response.body

let ws_prefix = "/ws/"

let handle t ~sw connection (http : Http.Request.t)
    (req : Auth.owner Auth.request) =
  let (module Session) = t.session in
  let view = Auth.view req in
  let path = Request_view.path view in
  let raw_name =
    String.sub path (String.length ws_prefix)
      (String.length path - String.length ws_prefix)
  in
  match Session_token.Session_name.of_string raw_name with
  | Error `Invalid_session_name -> refusal Refusal.Forbidden
  | Ok _ when not (Origin.same_origin (Front_auth.proxy_trust t.auth) view) ->
      refusal Refusal.Forbidden
  | Ok name -> (
      let query = Term_query.of_target (Http.Request.resource http) in
      let upgrade =
        Ws_handshake.check ~meth:(Http.Request.meth http)
          ~version:(Http.Request.version http)
          (Http.Request.headers http)
      in
      match Term_negotiation.negotiate query ~upgrade with
      | Error r -> text_response `Bad_request (Term_negotiation.refusal_text r)
      | Ok (key, negotiation) -> (
          let rows = int_param (Term_query.first query "rows") 40
          and cols = int_param (Term_query.first query "cols") 120 in
          match
            Term_attach.Target.make
              ~name:(Session_token.Session_name.to_string name)
              ~rows ~cols
          with
          | Error (`Invalid_name | `Invalid_geometry) ->
              (* the same rules as Session_name and int_param: unreachable *)
              refusal Refusal.Forbidden
          | Ok target -> (
              match
                Session.attach ~sw ~clock:t.clock ~timeout:5.0
                  (Session.start target negotiation)
              with
              | Error
                  ( Term_session.Host_unreachable | Term_session.Refused
                  | Term_session.Timeout | Term_session.V2_refused ) ->
                  refusal Refusal.Not_found
              | Ok attached ->
                  Ws_http.websocket ~clock:t.clock t.ws_config connection key
                    (Session.app attached (fun replaying ->
                         match
                           Session.admit
                             {
                               Front_auth.Owner_admission.auth = t.auth;
                               request = req;
                             }
                             ~register:(register t) replaying
                         with
                         | Ok live -> Session.relay ~wake:t.wake live
                         | Error closing -> closing)))))

let handle_control t serve connection http req =
  let view = Auth.view req in
  match Request_view.header view "origin" with
  | Request_view.One origin when origin <> "" && Origin.same_origin (Front_auth.proxy_trust t.auth) view ->
      (match Ws_handshake.check ~meth:(Http.Request.meth http)
         ~version:(Http.Request.version http) (Http.Request.headers http) with
       | Error _ -> text_response `Bad_request "WebSocket upgrade required"
       | Ok key ->
           Ws_http.websocket ~clock:t.clock { t.ws_config with queue = 1; max_message = 1024 }
             connection key (fun ws ->
               match Front_auth.Owner_admission.recheck { auth = t.auth; request = req } with
               | Error `Revoked -> Ws_close.Policy_logout
               | Ok proof ->
                   let revoked, unregister = register t proof in
                   Fun.protect ~finally:unregister (fun () ->
                     Eio.Fiber.first
                       (fun () -> match Eio.Promise.await revoked with
                         | Term_session.Logout -> Ws_close.Policy_logout
                         | Term_session.Restart -> Ws_close.Restart)
                       (fun () -> serve ws))))
  | Request_view.Absent | Request_view.Many | Request_view.One _ -> refusal Refusal.Forbidden
