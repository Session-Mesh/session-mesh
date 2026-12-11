(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Mail = Mesh_agent_mail
module Wake = Mesh_agent_wake
module Pi = Mesh_pi_wake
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
  pi : Pi.t;
  pi_items : Eio.Condition.t;  (** a Pi notice was queued, or the streams close *)
  mutable started : bool;
}

(* AGENT_WAKE_PRESETS *)
let wake_presets = [ "claude"; "opencode"; "gemini"; "vibe" ]

let create deps =
  let changed = Flag.create () in
  {
    deps;
    lock = Eio.Mutex.create ();
    changed;
    pi = Pi.create ~changed:(fun () -> Flag.set changed);
    pi_items = Eio.Condition.create ();
    started = false;
  }

let trigger t = Flag.set t.changed
let mail t = t.deps.mail
let blocking t f = t.deps.blocking f

(* use_ro: an exception releases the lock, as asyncio.Lock does; use_rw would
   poison it for every later call *)
let mutate t f =
  Eio.Mutex.use_ro t.lock (fun () -> t.deps.blocking f)

(* claude_wakes.unconfirmed() | codex_wakes.unconfirmed() *)
let unconfirmed t =
  Claude_poster.unconfirmed t.deps.claude @ Codex_wake.unconfirmed t.deps.codex

let note_inbox_read t ~name ~created =
  Claude_poster.note_inbox_read t.deps.claude ~name ~created;
  Codex_wake.note_inbox_read t.deps.codex ~name ~created
let get = Pyjson.get

(* Python's == between two decoded JSON numbers *)
let same_number (a : json) (b : json) =
  match a with
  | `Int i -> Py_request.number_equal b (float_of_int i)
  | `Float f -> Py_request.number_equal b f
  | _ -> false

let capable_declaration (item : json) =
  match get item "pty_capabilities" with
  | Some (`List values) ->
      let strings =
        List.filter_map (function `String s -> Some s | _ -> None) values
      in
      List.length strings = List.length values
      && List.length (List.sort_uniq compare strings) = List.length strings
      && List.mem "agent_wake_v1" strings
      && List.mem "human_input_lease_v1" strings
  | Some _ | None -> false

let number = function
  | `Int n -> Some (float_of_int n)
  | `Float f -> Some f
  | _ -> None

(* _claude_wake_housekeeping: the sockets and the remembered lines of
   incarnations the host no longer lists *)
let housekeeping t listed =
  let items = match listed with `List l -> l | _ -> [] in
  let claude = t.deps.claude in
  ignore
    (Claude_poster.sweep claude
       (List.map
          (fun item ->
            match get item "meta" with
            | Some (`Assoc _ as meta) -> Option.value (get meta "nonce") ~default:`Null
            | Some _ | None -> `Null)
          items));
  Claude_poster.retain claude
    (List.filter_map
       (fun item ->
         match (get item "name", Option.bind (get item "created") number) with
         | Some (`String n), Some c -> Some (n, c)
         | _ -> None)
       items)

(* _agent_wake_live *)
let targets t =
  match t.deps.host (`Assoc [ ("op", `String "list") ]) with
  | Host_request.Refused _ | Host_request.Refused_not_text
  | Host_request.Unreachable ->
      None
  | Host_request.Reply listed -> (
      match G4_routes.mail_live listed with
      | exception Invalid_argument _ -> None
      | Error () -> None
      | Ok live ->
          let items = match listed with `List l -> l | _ -> [] in
          let codex_exact = Codex_wake.exact_for t.deps.codex ~listed:items ~live in
          housekeeping t listed;
          (* {(name, created): item}: the last of a key wins *)
          let item_of identity =
            List.fold_left
              (fun found item ->
                match (get item "name", get identity "id") with
                | Some n, Some id
                  when n = id
                       &&
                       match (get item "created", get identity "created") with
                       | Some a, Some b -> same_number a b
                       | _ -> false ->
                    Some item
                | _ -> found)
              None items
          in
          Some
            (List.map
               (fun identity ->
                 let fields = match identity with `Assoc l -> l | _ -> [] in
                 let item = Option.value ~default:`Null (item_of identity) in
                 let agent =
                   match get identity "agent" with Some (`String a) -> a | _ -> ""
                 in
                 let thread =
                   match (get identity "id", Option.bind (get identity "created") number) with
                   | Some (`String id), Some created ->
                       List.find_map
                         (fun (n, c, th) ->
                           if n = id && Float.equal c created then Some th else None)
                         codex_exact
                   | _ -> None
                 in
                 let extra =
                   match thread with
                   | Some thread when agent = "codex" ->
                       (* The final queue verification waits for task completion
                          in the target rollout; nothing is typed. *)
                       [
                         ("wake_codex", `Assoc [ ("thread", `String thread) ]);
                         ("wake_capable", `Bool true);
                       ]
                   | Some _ | None ->
                   if agent <> "pi" && not (List.mem agent wake_presets) then
                     [ ("wake_unsupported", `Bool true); ("wake_capable", `Bool false) ]
                   else if List.mem agent wake_presets then
                     let facts =
                       match
                         ( get identity "id",
                           Option.bind (get item "meta") (fun m -> get m "nonce") )
                       with
                       | Some (`String name), Some (`String nonce) ->
                           Some
                             (Front_state.call t.deps.hub
                                (Front_state.Idle_facts
                                   (Mesh_session_state.Event_state.Incarnation.make
                                      ~name ~nonce)))
                       | _ -> None
                     in
                     let idle_since, idle_generation =
                       match facts with
                       | Some f ->
                           ( (match f.idle_since with Some s -> `Float s | None -> `Null),
                             match f.idle_generation with Some g -> `Int g | None -> `Null )
                       | None -> (`Null, `Null)
                     in
                     let nonce =
                       match get item "meta" with
                       | Some (`Assoc _ as meta) -> Option.value (get meta "nonce") ~default:`Null
                       | Some _ | None -> `Null
                     in
                     (* server-derived from this incarnation's nonce, never
                        from a request *)
                     let socket =
                       match Claude_poster.target t.deps.claude nonce with
                       | None -> []
                       | Some path ->
                           let turn =
                             match facts with
                             | Some { turn = Some k; _ } ->
                                 `String (Mesh_session_state.Hook_event.kind_to_string k)
                             | Some { turn = None; _ } | None -> `Null
                           in
                           [ ("wake_socket", `Assoc [ ("path", `String path); ("turn", turn) ]) ]
                     in
                     [ ("idle_since", idle_since); ("idle_generation", idle_generation) ]
                     @ socket
                     @ [ ("wake_capable", `Bool (capable_declaration item)) ]
                   else
                     let connected =
                       match G4_routes.identity_json identity with
                       | Some i -> Pi.connected t.pi i
                       | None -> false
                     in
                     [ ("wake_capable", `Bool connected) ]
                 in
                 `Assoc (fields @ extra))
               live))

let refusal reason = { Wake.ok = false; accepted = false; reason = Some reason }

(* wake_notify *)
let notify ?(on_definite_refusal = ignore) t (r : Wake.request) =
  let definitely_refused reason =
    on_definite_refusal ();
    refusal reason
  in
  match r.agent with
  | "pi" ->
      let notified =
        Pi.notify t.pi ~now:(t.deps.mono ()) ~name:r.name ~created:r.created
          ~notification_id:r.notification_id ~count:r.count
      in
      Eio.Condition.broadcast t.pi_items;
      Ok
        (match notified with
        | Pi.Accepted -> { Wake.ok = true; accepted = true; reason = None }
        | Pi.Not_connected -> definitely_refused "not_connected"
        | Pi.Not_confirmed -> refusal "not_confirmed")
  | "codex" ->
      let reply = Codex_wake.post t.deps.codex r ~wake:(List.assoc_opt "wake_codex" r.extras) in
      (* A throttle or failed final identity/idle check records no queue
         attempt. An unconfirmed attempt, which might have run, stays held. *)
      if not reply.accepted
         && List.mem reply.reason [ Some "throttled"; Some "stale_incarnation" ]
      then on_definite_refusal ();
      Ok reply
  | _ -> (
      let name = Name.to_string r.name and created = Stamp.to_float r.created in
      let socket =
        match List.assoc_opt "wake_socket" r.extras with
        | Some (`Assoc _ as w) -> (
            match (get w "path", get w "turn") with
            | Some (`String path), turn ->
                Some
                  {
                    Claude_poster.path;
                    turn = (match turn with Some (`String s) -> Some s | _ -> None);
                  }
            | _ -> None)
        | Some _ | None -> None
      in
      (* No keystroke: one fixed line on the session's own socket; once a line
         was written for this batch nothing is ever typed for it. None (no
         line could be written) falls back to the typed notice. *)
      let notification_id = Hex32.to_string r.notification_id in
      let holds () =
        Claude_poster.holds t.deps.claude ~name ~created ~notification_id
      in
      let posted =
        if
          socket <> None || holds ()
        then
          Claude_poster.post t.deps.claude ~name ~created:(Stamp.to_json r.created)
            ~notification_id ~count:r.count socket
        else None
      in
      match posted with
      | Some Claude_poster.Accepted -> Ok { Wake.ok = true; accepted = true; reason = None }
      | Some (Claude_poster.Refused reason) ->
          (* A busy turn can also defer a line that has already been sent. *)
          if reason = "not_idle" && not (holds ()) then Ok (definitely_refused reason)
          else Ok (refusal reason)
      | None ->
      match List.assoc_opt "idle_since" r.extras with
      | None | Some `Null -> Ok (definitely_refused "not_idle")
      | Some _ -> (
          let message =
            match Wake.request_to_json r with
            | `Assoc l ->
                `Assoc
                  (List.filter
                     (fun (k, _) ->
                       not
                         (List.mem k
                            [ "idle_generation"; "wake_socket"; "wake_codex" ]))
                     l)
            | other -> other
          in
          match t.deps.host message with
          | Host_request.Refused _ | Host_request.Refused_not_text
          | Host_request.Unreachable ->
              Error `Transport_failure
          | Host_request.Reply reply -> (
              match Wake.reply_of_json reply with
              | None -> Error `Transport_failure
              | Some result ->
                  (* These replies happen before a notice can enter the PTY
                     queue, including enqueue_submit returning false. *)
                  (if not result.accepted && not result.ok
                     && List.mem result.reason
                        [ Some "human_dirty"; Some "switch_input_fenced";
                          Some "unsupported_foreground"; Some "input_refused";
                          Some "not_idle" ]
                   then on_definite_refusal ());
                  (if result.ok && result.accepted then
                     let generation =
                       match List.assoc_opt "idle_generation" r.extras with
                       | Some (`Int g) -> Some g
                       | _ -> None
                     in
                     let name = Name.to_string r.name in
                     if
                       not
                         (Front_state.call t.deps.hub
                            (Front_state.Still_idle { name; generation }))
                     then
                       (* _cancel_pending_notice: best effort *)
                       ignore
                         (t.deps.host
                            (`Assoc
                               [
                                 ("op", `String "cancel_submit");
                                 ("name", `String name);
                                 ("created", Stamp.to_json r.created);
                               ])));
                  Ok result)))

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
    Pi.sweep t.pi ~now;
    let wait =
      match Pi.next_expiry t.pi with
      | Some at -> Float.min 1. (Float.max 0.01 (at -. now))
      | None -> 1.
    in
    ignore (t.deps.within wait (fun () -> Eio.Condition.await_no_mutex t.pi_items));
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
  Pi.close t.pi;
  Eio.Condition.broadcast t.pi_items

(* ---------------------------------------------------------------- Pi streams *)

type stream_refusal = Closing | Already_connected

let heartbeat_seconds = 15.

let line_of_item = function
  | Pi.Notice { notification_id; count } ->
      Some
        (Printf.sprintf {|{"notification_id":"%s","count":%d}|}
           (Hex32.to_string notification_id)
           count)
  | Pi.Close -> None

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
  match Pi.connect t.pi identity with
  | Error `Closing -> Error Closing
  | Error `Already_connected -> Error Already_connected
  | Ok connection ->
      Ok
        (`Stream
           (fun input w ->
             Fun.protect ~finally:(fun () -> Pi.disconnect t.pi connection)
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
               match Pi.take connection with
               | Some item -> Some item
               | None ->
                   let remaining = deadline -. t.deps.mono () in
                   if remaining <= 0. then None
                   else (
                     ignore
                       (t.deps.within remaining (fun () ->
                            Eio.Condition.await_no_mutex t.pi_items));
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
  Pi.acknowledge t.pi ~now:(t.deps.mono ()) identity notification_id
