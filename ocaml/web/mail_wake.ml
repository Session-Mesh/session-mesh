(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Mail = Mesh_agent_mail
module Wake = Mesh_agent_wake
module Delivery = Client_delivery
module Pyjson = Mesh_project_reads.Pyjson
open Mesh_mail_ids

type json = Yojson.Safe.t

(* asyncio.Event with clear-on-wait *)
module Flag = struct
  type t = unit Eio.Stream.t

  let create () : t = Eio.Stream.create 1
  let set (t : t) = if Eio.Stream.length t = 0 then Eio.Stream.add t ()
  let wait (t : t) = Eio.Stream.take t
  let clear (t : t) = ignore (Eio.Stream.take_nonblocking t)
end

type deps = {
  hub : Front_state.t;
  environment : Client_intf.environment;
  mail : Mail.t;
  host : json -> Host_request.outcome;
  blocking : 'a. (unit -> 'a) -> 'a;
  mono : unit -> float;
  within : float -> (unit -> unit) -> bool;
  log : string -> unit;
  claude : Claude_poster.t;
  codex : Codex_wake.t;
}

type t = {
  deps : deps;
  lock : Eio.Mutex.t;  (** Dispatcher._mailbox_lock *)
  changed : Flag.t;  (** Dispatcher._changed *)
  signals : Client_registry.signals;
  items : Eio.Condition.t;  (** a Pi notice was queued, or the streams close *)
  mutable started : bool;
}

let create deps =
  let changed = Flag.create () in
  let items = Eio.Condition.create () in
  let host request = match deps.host request with
    | Host_request.Reply reply -> Ok reply
    | Refused reason -> Error (Pty_error.Refused reason)
    | Refused_not_text -> Error Pty_error.Refused_not_text
    | Unreachable -> Error (Pty_error.Transport Closed)
  in
  let runtime = Delivery.create_runtime ~environment:deps.environment ~host
    ~now:deps.mono
    ~still_idle:(fun ~name ~generation ->
      Front_state.call deps.hub (Front_state.Still_idle { name; generation }))
    ~condition:{ await = (fun () -> Eio.Condition.await_no_mutex items);
                 broadcast = (fun () -> Eio.Condition.broadcast items) }
    ~changed:(fun () -> Flag.set changed) ~claude:deps.claude ~codex:deps.codex ()
  in
  { deps; lock = Eio.Mutex.create (); changed; items;
    signals = Client_registry.signals Mesh_clients.registry runtime; started = false }

let trigger t = Flag.set t.changed
let mail t = t.deps.mail
let blocking t f = t.deps.blocking f

(* use_ro: an exception releases the lock, as asyncio.Lock does; use_rw would
   poison it for every later call *)
let mutate t f =
  Eio.Mutex.use_ro t.lock (fun () -> t.deps.blocking f)

let unconfirmed t = Client_registry.signal_unconfirmed t.signals

let note_inbox_read t ~name ~created =
  Client_registry.signal_broadcast t.signals (Inbox_read { name; created })
let get = Pyjson.get

(* Python's == between two decoded JSON numbers *)
let same_number (a : json) (b : json) =
  match a with
  | `Int i -> Py_request.number_equal b (float_of_int i)
  | `Float f -> Py_request.number_equal b f
  | _ -> false

(* Host validation and idle facts are generic. Each client owns target readiness,
   native discovery, transport invocation and receipt state. *)
let targets t =
  match t.deps.host (`Assoc [ "op", `String "list" ]) with
  | Host_request.Refused _ | Refused_not_text | Unreachable -> None
  | Reply listed ->
      match G4_routes.mail_live listed with
      | exception Invalid_argument _ -> None
      | Error () -> None
      | Ok live ->
          let items = match listed with `List items -> items | _ -> [] in
          Client_registry.signal_broadcast t.signals
            (Observe { listed = items; live = List.filter_map G4_routes.identity_json live });
          let item_of identity =
            List.fold_left (fun found item ->
              match get item "name", get identity "id", get item "created", get identity "created" with
              | Some name, Some id, Some created, Some stamp when name = id && same_number created stamp -> Some item
              | _ -> found) None items
          in
          Some (List.map (fun identity ->
            let fields = match identity with `Assoc fields -> fields | _ -> [] in
            match G4_routes.identity_json identity with
            | None -> identity
            | Some who ->
                let item = Option.value ~default:`Null (item_of identity) in
                let facts =
                  match Option.bind (get item "meta") (fun meta -> get meta "nonce") with
                  | Some (`String nonce) ->
                      Some (Front_state.call t.deps.hub (Front_state.Idle_facts
                        (Mesh_session_state.Event_state.Incarnation.make
                          ~name:(Name.to_string who.name) ~nonce)))
                  | Some _ | None -> None
                in
                let idle_since, idle_generation, turn = match facts with
                  | None -> None, None, None
                  | Some facts -> facts.idle_since, facts.idle_generation,
                      Option.map Mesh_session_state.Hook_event.kind_to_string facts.turn
                in
                let target = { Delivery.identity = who; host = item; idle_since; idle_generation; turn } in
                let enrichment = match Client_registry.signal_call t.signals ~name:who.agent (Target target) with
                  | Some enrichment -> enrichment
                  | None -> { Delivery.readiness = Unsupported; extras = [] }
                in
                let capability = match enrichment.readiness with
                  | Delivery.Ready -> [ "wake_capable", `Bool true ]
                  | Waiting -> [ "wake_capable", `Bool false ]
                  | Unsupported -> [ "wake_unsupported", `Bool true; "wake_capable", `Bool false ]
                in
                `Assoc (fields @ enrichment.extras @ capability)) live)

let refusal reason = { Wake.ok = false; accepted = false; reason = Some reason }

let notify ?(on_definite_refusal = ignore) t (request : Wake.request) =
  match Client_registry.signal_call t.signals ~name:request.agent (Send request) with
  | None -> on_definite_refusal (); Ok (refusal "wake_unsupported")
  | Some outcome ->
      if outcome.definite_refusal then on_definite_refusal ();
      match outcome.delivery with
      | Client_signal.Received reply | Submitted reply | Deferred reply | Uncertain reply -> Ok reply
      | Unavailable reason ->
          if not outcome.definite_refusal then on_definite_refusal ();
          Ok (refusal reason)
      | Transport_failure -> Error `Transport_failure

let connector_notice t ~(recipient : Identity.t) ~reserve ~defer =
  Eio.Mutex.use_ro t.lock (fun () ->
      match targets t with
      | None -> ()
      | Some entries ->
          let target =
            List.find_map (fun item ->
                match Wake.target_of_json item with
                | Some target when Identity.equal target.identity recipient
                    && target.wake_capable && not target.wake_unsupported -> Some target
                | Some _ | None -> None) entries
          in
          match target with
          | None -> ()
          | Some target ->
              match reserve () with
              | None -> ()
              | Some (batch, ids, lease) -> (
                  match Hex32.of_string (String.sub batch 0 32) with
                  | None -> ()
                  | Some notification_id ->
                      let request =
                        {
                          Wake.name = recipient.name;
                          created = recipient.created;
                          agent = recipient.agent;
                          notification_id;
                          count = List.length ids;
                          through_seq = 1;
                          extras = target.extras;
                        }
                      in
                      ignore
                        (notify
                           ~on_definite_refusal:(fun () -> defer ids lease)
                           t request)))

let pass t =
  (* before the host's list: the pass prunes by it (Mesh_agent_mail.Live) *)
  let listed_at = Wall_clock.now () in
  match targets t with
  | None -> Wake.Transport_deferred
  | Some live -> (
      match Wake.targets_of_json live with
      | Error `Malformed -> Wake.Transport_deferred
      | Ok targets -> (
          match
            Wake.Dispatcher.dispatch_once
              ~mailbox:{ Wake.Dispatcher.run = t.deps.blocking }
              t.deps.mail ~notify:(notify t) ~listed_at targets
          with
          | Ok outcome -> outcome
          | Error _ -> Wake.Transport_deferred))

(* Dispatcher._run *)
let run t =
  let config = Wake.Dispatcher.default_config in
  let rec loop retry =
    Flag.wait t.changed;
    let outcome =
      (* released, never poisoned, when the pass raises *)
      try Eio.Mutex.use_ro t.lock (fun () -> pass t) with
      | Eio.Cancel.Cancelled _ as c -> raise c
      | exn ->
          t.deps.log ("agent wakes: " ^ Printexc.to_string exn);
          Wake.Transport_deferred
    in
    let next = Wake.Dispatcher.next config ~retry outcome in
    (match next.wait with
    | Wake.Dispatcher.Sleep_until_deadline seconds ->
        (* triggers are coalesced, never shorten the deadline *)
        let deadline = t.deps.mono () +. seconds in
        let rec hold () =
          let remaining = deadline -. t.deps.mono () in
          if remaining > 0. && t.deps.within remaining (fun () -> Flag.wait t.changed)
          then hold ()
        in
        hold ()
    | Wake.Dispatcher.Wait_trigger_up_to seconds ->
        ignore (t.deps.within seconds (fun () -> Flag.wait t.changed));
        Flag.clear t.changed
    | Wake.Dispatcher.Wait_trigger -> ());
    if next.rerun then Flag.set t.changed;
    loop next.retry
  in
  loop (Wake.Dispatcher.initial_retry config)

(* the timers of the Pi notices: each expiry calls the trigger *)
let expire t =
  let rec loop () =
    let now = t.deps.mono () in
    Client_registry.signal_broadcast t.signals Sweep;
    let wait =
      match Client_registry.signal_next_expiry t.signals with
      | Some at -> Float.min 1. (Float.max 0.01 (at -. now))
      | None -> 1.
    in
    ignore (t.deps.within wait (fun () -> Eio.Condition.await_no_mutex t.items));
    loop ()
  in
  loop ()

let start ~sw t =
  if t.started then invalid_arg "Mail_wake.start: started twice";
  t.started <- true;
  Eio.Fiber.fork_daemon ~sw (fun () -> run t);
  Eio.Fiber.fork_daemon ~sw (fun () -> expire t);
  trigger t

let shutdown t =
  Client_registry.signal_broadcast t.signals Close

(* ---------------------------------------------------------------- Pi streams *)

type stream_refusal = Closing | Already_connected

let heartbeat_seconds = 15.

let line_of_item = function
  | Delivery.Notice { notification_id; count } ->
      Some
        (Printf.sprintf {|{"notification_id":"%s","count":%d}|}
           (Hex32.to_string notification_id)
           count)
  | Delivery.Close -> None

exception Peer_gone

(* response.write: refused once the peer's end of the connection is gone, as
   aiohttp refuses to write to a closing transport *)
let chunk ~gone w data =
  if !gone then raise Peer_gone;
  Eio.Buf_write.string w (Printf.sprintf "%x\r\n" (String.length data));
  Eio.Buf_write.string w data;
  Eio.Buf_write.string w "\r\n";
  Eio.Buf_write.flush w

let pi_stream t identity ~keep_alive =
  match Client_registry.signal_call t.signals ~name:"pi" (Connect identity) with
  | None | Some (Error Delivery.Stream_unsupported) -> invalid_arg "Pi stream backend unavailable"
  | Some (Error Closing) -> Error Closing
  | Some (Error Already_connected) -> Error Already_connected
  | Some (Ok connection) ->
      Ok
        (`Stream
           (fun input w ->
             Fun.protect ~finally:connection.disconnect
             @@ fun () ->
             Eio.Switch.run @@ fun sw ->
             (* the peer's end of input, seen without consuming a byte (a
                pipelined request stays for the server) *)
             let gone = ref false in
             Eio.Fiber.fork_daemon ~sw (fun () ->
                 (match Eio.Buf_read.ensure input 1 with
                 | () -> ()
                 | exception End_of_file -> gone := true
                 | exception (Eio.Cancel.Cancelled _ as c) -> raise c
                 | exception _ -> gone := true);
                 `Stop_daemon);
             let chunk = chunk ~gone in
             (* the next item, or None after 15 s without one *)
             let rec next deadline =
               match connection.take () with
               | Some item -> Some item
               | None ->
                   let remaining = deadline -. t.deps.mono () in
                   if remaining <= 0. then None
                   else (
                     ignore
                       (t.deps.within remaining (fun () ->
                            Eio.Condition.await_no_mutex t.items));
                     next deadline)
             in
             let rec loop () =
               match next (t.deps.mono () +. heartbeat_seconds) with
               | None ->
                   chunk w "{\"heartbeat\":true}\n";
                   loop ()
               | Some item -> (
                   match line_of_item item with
                   | Some line ->
                       chunk w (line ^ "\n");
                       loop ()
                   | None -> ())
             in
             match
               Eio.Buf_write.string w
                 "HTTP/1.1 200 OK\r\n\
                  Content-Type: application/x-ndjson\r\n\
                  Cache-Control: no-store\r\n\
                  Transfer-Encoding: chunked\r\n\
                  \r\n";
               chunk w "{\"ready\":true}\n";
               loop ();
               Eio.Buf_write.string w "0\r\n\r\n";
               Eio.Buf_write.flush w
             with
             | () -> if keep_alive && not !gone then `Reusable else `Close
             | exception (Eio.Cancel.Cancelled _ as c) -> raise c
             | exception _ -> `Close))

let pi_acknowledge t identity notification_id =
  Option.value ~default:false (Client_registry.signal_call t.signals ~name:"pi" (Acknowledge (identity, notification_id)))
