(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type config = {
  max_message : int;
  heartbeat : float option;
  close_timeout : float;
  queue : int;
}

let default_config =
  {
    max_message = 4 * 1024 * 1024;
    heartbeat = Some 25.0;
    close_timeout = 10.0;
    queue = 4;
  }

type incoming = Text of string | Binary of string

type ending =
  | Peer_closed of Ws_close.received
  | Violation of Ws_close.t
  | Peer_gone
  | No_pong
  | Server_closed of Ws_close.t

(* What the writer takes: whole frames only. The close frame carries the
   promise resolved once it has been flushed. *)
type queued =
  | Data of Ws_frame.Out.data Ws_frame.Out.t
  | Control of Ws_frame.Out.control Ws_frame.Out.t
  | Close of Ws_frame.Out.closing Ws_frame.Out.t * unit Eio.Promise.u

type t = {
  incoming : incoming Eio.Stream.t;
  outgoing : queued Eio.Stream.t;
  mutable ending : ending option;
  ended : unit Eio.Promise.t;
  set_ended : unit Eio.Promise.u;
  peer_done : unit Eio.Promise.t;
      (** the peer's close frame arrived, or its input ended *)
  set_peer_done : unit Eio.Promise.u;
  mutable closing : bool;  (** data from the peer is now dropped *)
  mutable last_rx : float;
}

let finish t e =
  match t.ending with
  | None ->
      t.ending <- Some e;
      Eio.Promise.resolve t.set_ended ()
  | Some _ -> ()

let peer_done t =
  if not (Eio.Promise.is_resolved t.peer_done) then
    Eio.Promise.resolve t.set_peer_done ()

let ending t = t.ending
let current_ending t = match t.ending with Some e -> e | None -> assert false

(* [f] unless the connection ends first. If both happen, the connection's end
   wins and [f]'s result is dropped (a received message, or a frame already
   queued, which the writer still sends before the close frame). *)
let unless_ended t f =
  match t.ending with
  | Some e -> Error e
  | None ->
      Eio.Fiber.first
        (fun () -> Ok (f ()))
        (fun () ->
          Eio.Promise.await t.ended;
          Error (current_ending t))

let receive t = unless_ended t (fun () -> Eio.Stream.take t.incoming)

let send t frame =
  unless_ended t (fun () -> Eio.Stream.add t.outgoing (Data frame))

let bytes_of = function
  | Data f -> Ws_frame.Out.bytes f
  | Control f -> Ws_frame.Out.bytes f
  | Close (f, _) -> Ws_frame.Out.bytes f

(* A writer batch is an opportunistic drain of frames already queued. Keep its
   copied bytes small; one frame may cross the target because frames are whole. *)
let max_batch_bytes = 64 * 1024

(* The only fiber that touches [output]. [Buf_write.string] copies the whole
   frame into the buffer without yielding, so frames never interleave. Draining
   queued frames reduces small writes, but stops when the queue is empty or the
   byte target is reached so idle frames and control frames are not held behind
   a timer or an unbounded batch. The flush makes a peer that does not read hold
   this fiber, hence the queue, hence the senders. *)
let writer t output =
  let rec batch total q =
    let bytes = bytes_of q in
    let size = String.length bytes in
    Eio.Buf_write.string output bytes;
    match q with
    | Close (_, flushed) ->
        (* nothing is written after a close frame *)
        Eio.Buf_write.flush output;
        Eio.Promise.resolve flushed ();
        false
    | Data _ | Control _ when size >= max_batch_bytes - total ->
        Eio.Buf_write.flush output;
        true
    | Data _ | Control _ -> (
        match Eio.Stream.take_nonblocking t.outgoing with
        | Some next -> batch (total + size) next
        | None ->
            Eio.Buf_write.flush output;
            true)
  in
  let rec loop () =
    let q = Eio.Stream.take t.outgoing in
    if batch 0 q then loop ()
  in
  try loop ()
  with Eio.Io _ | Eio.Buf_write.Flush_aborted | End_of_file | Failure _ ->
    finish t Peer_gone

let deliver t message = if not t.closing then Eio.Stream.add t.incoming message

let handle t = function
  | Ws_frame.Message (Text s) -> deliver t (Text s)
  | Message (Binary s) -> deliver t (Binary s)
  | Message (Ping p) -> (
      if not t.closing then
        match Ws_frame.Out.pong p with
        | Ok pong -> Eio.Stream.add t.outgoing (Control pong)
        | Error `Too_long -> assert false (* the decoder bounds pings to 125 *))
  | Message (Pong _) -> ()
  | Message (Close received) ->
      (* nothing the peer sends after its close is answered *)
      t.closing <- true;
      finish t (Peer_closed received);
      peer_done t
  | Failed code ->
      t.closing <- true;
      finish t (Violation code)

(* Reads until the input ends: after a violation or the peer's close, the
   bytes are still read (and dropped) so that the peer sees the server's close
   frame before the connection is dropped. *)
let reader t clock config input =
  let decoder = Ws_frame.decoder ~max_message:config.max_message in
  let rec loop () =
    Eio.Buf_read.ensure input 1;
    let view = Eio.Buf_read.peek input in
    let n = min (Cstruct.length view) 65536 in
    let chunk = Cstruct.to_string ~off:0 ~len:n view in
    Eio.Buf_read.consume input n;
    t.last_rx <- Eio.Time.now clock;
    List.iter (handle t) (Ws_frame.feed decoder chunk ~off:0 ~len:n);
    loop ()
  in
  try loop ()
  with End_of_file | Eio.Io _ ->
    finish t Peer_gone;
    peer_done t

let heartbeat t clock interval =
  let rec idle () =
    let due = t.last_rx +. interval in
    if Eio.Time.now clock < due then (
      Eio.Time.sleep_until clock due;
      idle ())
    else
      let seen = t.last_rx in
      let deadline = Eio.Time.now clock +. (interval /. 2.0) in
      (match Ws_frame.Out.ping "" with
      | Ok _ when t.closing -> ()
      | Ok ping ->
          Eio.Fiber.first
            (fun () -> Eio.Stream.add t.outgoing (Control ping))
            (fun () -> Eio.Time.sleep_until clock deadline)
      | Error `Too_long -> assert false);
      Eio.Time.sleep_until clock deadline;
      if t.last_rx = seen then finish t No_pong else idle ()
  in
  idle ()

let drain t =
  let rec go () =
    match Eio.Stream.take_nonblocking t.incoming with
    | Some _ -> go ()
    | None -> ()
  in
  go ()

let serve ~clock config ~input ~output ~shutdown app =
  if config.queue < 1 || config.max_message < 0 || config.close_timeout < 0.0
  then invalid_arg "Ws_conn.serve";
  let ended, set_ended = Eio.Promise.create () in
  let peer_done_p, set_peer_done = Eio.Promise.create () in
  let t =
    {
      incoming = Eio.Stream.create 1;
      outgoing = Eio.Stream.create config.queue;
      ending = None;
      ended;
      set_ended;
      peer_done = peer_done_p;
      set_peer_done;
      closing = false;
      last_rx = Eio.Time.now clock;
    }
  in
  let dropped = ref false in
  let drop_once () =
    if not !dropped then (
      dropped := true;
      shutdown `All)
  in
  Fun.protect ~finally:drop_once @@ fun () ->
  Eio.Switch.run @@ fun sw ->
  Eio.Fiber.fork_daemon ~sw (fun () ->
      reader t clock config input;
      `Stop_daemon);
  Eio.Fiber.fork_daemon ~sw (fun () ->
      writer t output;
      `Stop_daemon);
  (match config.heartbeat with
  | None -> ()
  | Some interval ->
      Eio.Fiber.fork_daemon ~sw (fun () ->
          heartbeat t clock interval;
          `Stop_daemon));
  (* 1. the application, unless the connection ends first *)
  (match
     Eio.Fiber.first
       (fun () -> Some (app t))
       (fun () ->
         Eio.Promise.await ended;
         None)
   with
  | Some code -> finish t (Server_closed code)
  | None -> ());
  let ending = current_ending t in
  (* 2. the close frame, when someone can still read it *)
  let close =
    match ending with
    | Peer_gone | No_pong -> None
    | Peer_closed _ -> Some (Ws_close.Normal, `Peer_first)
    | Violation code | Server_closed code -> Some (code, `Server_first)
  in
  (match close with
  | None -> ()
  | Some (code, who) ->
      t.closing <- true;
      drain t;
      (* 3. flushed; when the server closes first, its side of the TCP
         connection is shut (the server closes first, RFC 6455 section
         7.1.1) and the peer's close frame or end of input awaited, all within
         the timeout. The input is still read meanwhile: dropping a socket
         with unread input would reset the connection, which can destroy the
         close frame before the peer reads it. *)
      let flushed, set_flushed = Eio.Promise.create () in
      ignore
        (Eio.Time.with_timeout clock config.close_timeout (fun () ->
             Eio.Stream.add t.outgoing
               (Close (Ws_frame.Out.close code, set_flushed));
             Eio.Promise.await flushed;
             (match who with
             | `Server_first ->
                 shutdown `Send;
                 Eio.Promise.await t.peer_done
             | `Peer_first -> ());
             Ok ())));
  (* 4. drop the transport: whatever is unsent is abandoned, and the reader
     and writer, which may be blocked on it, return *)
  drop_once ();
  ending
