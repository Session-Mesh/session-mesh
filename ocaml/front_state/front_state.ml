(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Sessions_state = Mesh_session_state.Sessions_state
module Event_state = Mesh_session_state.Event_state
module Hook_event = Mesh_session_state.Hook_event
module Signal_bus = Mesh_server_state.Signal_bus

module Signals = Signal_bus.Make (struct
  type t = float
end)

type host_reply =
  | Reply of Yojson.Safe.t
  | Refused of string
  | Refused_not_text
  | Unreachable

type host_read = {
  raw : Yojson.Safe.t list;
  listed : bool;
  identity : string option;
  order : float;
}

module Https = struct
  type t = Stub
  type error = Not_available

  let stub = Stub
  let post Stub ~url:_ ~headers:_ ~body:_ = Error Not_available
end

type claim = {
  name : string;
  created : float;
  nonce : string;
  agent : string;
  sid : string;
  evidence : string;
  fill_only : bool;
}

type effects = {
  wall : unit -> float;
  mono : unit -> float;
  sleep : float -> unit;
  random_bytes : int -> string;
  host : Yojson.Safe.t -> host_reply;
  pty : 'a. 'a Pty_op.t -> ('a, Pty_error.t) result;
  read_host : unit -> host_read;
  pi_foreground : leader:int -> reported:int -> (int * float) option;
  claim_conversation : claim -> unit;
  wake_trigger : unit -> unit;
  log : string -> unit;
  https : Https.t;
}

type listing = {
  rows : Yojson.Safe.t list;
  top : (string * Yojson.Safe.t) list;
  listed : bool;
}

type extras = {
  update : Yojson.Safe.t option;
  session_requests : Yojson.Safe.t option;
  agent_mail_consent : Yojson.Safe.t option;
  forge_watch_requests : Yojson.Safe.t option;
  forge_watch : Yojson.Safe.t option;
}

let forge_watch_off = Sessions_state.forge_watch_off

type builder = {
  build :
    Yojson.Safe.t list -> Yojson.Safe.t list * (string * Yojson.Safe.t) list;
}

module type PRODUCER = sig
  val membership : Yojson.Safe.t list -> builder

  val round : host_read -> listing
  val unconfirmed : unit -> (string * float) list
  val extras : unit -> extras
end

type recorded =
  | Duplicate
  | Stale
  | Applied of { previous : Hook_event.kind option }

(** What the wake dispatcher reads of an incarnation's hook events
    ([_agent_wake_live]): its last finished turn, the generation of that turn
    and the current kind. *)
type idle = {
  idle_since : float option;  (** [event_state.idle_since] *)
  idle_generation : int option;  (** [event_state.idle_generation] *)
  turn : Hook_event.kind option;  (** [event_state.current_type] *)
}

type _ request =
  | Take_token : Event_state.Incarnation.t -> bool request
  | Foreign :
      Event_state.Incarnation.t * Hook_event.t * string option
      -> Event_state.foreign option request
  | Record : {
      incarnation : Event_state.Incarnation.t;
      event : Hook_event.t;
      pi_process : (int * float) option;
    }
      -> recorded request
  | Expose : {
      mesh : Yojson.Safe.t list;
      raw : Yojson.Safe.t list;
      prune : bool;
      read_at : float option;  (** monotonic time before the host read, when known *)
    }
      -> Yojson.Safe.t list request
  | Event_report : Yojson.Safe.t request
  | Ask_round : (int * float) request
  | Want_round : unit request
  | Answered : {
      ticket : int;
      start : float;
      seconds : float;
      wait_complete : bool;
    }
      -> bool request
  | Answer : { since : int option; client_version : string } -> string request
  | Publish_signal : Yojson.Safe.t * float -> bool request
  | Discard_board_signal : string -> unit request
  | Discard_board_signal_of : string * float -> unit request
  | Signals : Signal_bus.reference list request
  | Begin_read : string -> unit request
  | End_read : string -> unit request
  | Membership : { read : host_read; builder : builder } -> unit request
  | Round_host : host_read -> unit request
  | Has_top : bool request
  | Round_publish : {
      listing : listing;
      unconfirmed : (string * float) list;
    }
      -> unit request
  | Round_started : unit request
  | Round_finished : unit request
  | Set_extras : extras -> unit request
  | Purge_board_signals : (string * float) list -> unit request
  | Idle_facts : Event_state.Incarnation.t -> idle request
  | Still_idle : { name : string; generation : int option } -> bool request
  | Open_record : {
      session : string;
      identity : float;
      command : Open_queue.command;
    }
      -> bool request
  | Open_discard : {
      family : Open_queue.family;
      session : string;
      identity : float option;
    }
      -> unit request
  | Control_opens : Yojson.Safe.t list request
  | Open_snapshot : (string * float) list option -> Yojson.Safe.t list request
  | Open_document : (int -> Yojson.Safe.t) -> unit request
  | Open_targets : string -> string list request
  | Board_updated : {
      envelope : Yojson.Safe.t;
      identity : float;
      name : string;
      refresh : bool;
    }
      -> bool request

(* A message: the request and where its answer goes. *)
type message =
  | Message : 'a request * ('a, exn) result Eio.Promise.u -> message

(* asyncio.Event with clear-on-wait: a stream of one place. *)
module Flag = struct
  type t = unit Eio.Stream.t

  let create () : t = Eio.Stream.create 1
  let set (t : t) = if Eio.Stream.length t = 0 then Eio.Stream.add t ()
  let wait (t : t) = Eio.Stream.take t
end

(* What only the owner fiber touches. *)
type owned = {
  sessions : Sessions_state.t;
  events : Event_state.t;
  mutable signals : Signals.t;
  opens : Open_queue.t;
}

type t = {
  effects : effects;
  owned : owned;
  inbox : message Eio.Stream.t;
  wanted : Flag.t;  (** a round is wanted *)
  read_wanted : Flag.t;  (** a read of the host's list is wanted *)
  diff_key : string;
  mutable running : bool;
  stop : unit Eio.Promise.t * unit Eio.Promise.u;
}

exception Shut_down

let restore_guard = "exact-v1"

let hex s =
  String.concat ""
    (List.init (String.length s) (fun i ->
         Printf.sprintf "%02x" (Char.code s.[i])))

let create effects =
  let instance = hex (effects.random_bytes 8) in
  {
    effects;
    owned =
      {
        sessions = Sessions_state.create ~now:(effects.wall ()) ~instance;
        events = Event_state.create ();
        signals = Signals.create Signal_bus.Limit.default;
        opens = Open_queue.create ~now:(effects.wall ());
      };
    inbox = Eio.Stream.create max_int;
    wanted = Flag.create ();
    read_wanted = Flag.create ();
    diff_key = effects.random_bytes 32;
    running = false;
    stop = Eio.Promise.create ();
  }

let diff_selector_key t = t.diff_key
let effects t = t.effects

let sessions_read (r : host_read) : Sessions_state.read =
  { Sessions_state.raw = r.raw; listed = r.listed; order = r.order }

(* The owner's step: pure work on the owned values, no I/O, no wait. *)
let handle : type a. t -> a request -> a =
 fun t request ->
  let o = t.owned and e = t.effects in
  match request with
  | Take_token inc -> Event_state.take_token o.events inc ~mono:(e.mono ())
  | Foreign (inc, event, agent) -> Event_state.foreign o.events inc event ~agent
  | Record { incarnation; event; pi_process } ->
      if Event_state.duplicate o.events incarnation event.id then Duplicate
      else
        let previous = Event_state.current_type o.events incarnation in
        if Event_state.apply o.events incarnation event ~pi_process then
          Applied { previous }
        else Stale
  | Expose { mesh; raw; prune; read_at } ->
      Event_state.expose ~prune ?read_at o.events ~mesh ~raw
  | Event_report -> Event_state.report o.events
  | Ask_round ->
      Flag.set t.wanted;
      Flag.set t.read_wanted;
      (Sessions_state.next_ticket o.sessions, e.mono ())
  | Want_round -> Flag.set t.wanted
  | Answered { ticket; start; seconds; wait_complete } ->
      Sessions_state.wait_answered o.sessions ~ticket ~start ~mono:(e.mono ())
        ~seconds ~wait_complete
  | Answer { since; client_version } ->
      Sessions_state.answer o.sessions ~since ~now:(e.wall ()) ~mono:(e.mono ())
        ~client_version ~restore_guard
  | Publish_signal (envelope, created) -> (
      match Signals.publish o.signals envelope ~identity:created with
      | Ok next ->
          o.signals <- next;
          true
      | Error Signal_bus.Invalid_signal -> false)
  | Discard_board_signal name ->
      let next, _ =
        Signals.discard o.signals ~signal_type:"board.updated" ~kind:"board"
          ~id:name
      in
      o.signals <- next
  | Discard_board_signal_of (name, created) ->
      let next, _ =
        Signals.discard_if o.signals (fun reference identity ->
            String.equal reference.Signal_bus.id name && Float.equal identity created)
      in
      o.signals <- next
  | Signals -> Signals.snapshot o.signals
  | Begin_read key -> Sessions_state.begin_read o.sessions ~key ~mono:(e.mono ())
  | End_read key -> Sessions_state.end_read o.sessions ~key
  | Membership { read; builder } ->
      Sessions_state.members o.sessions ~now:(e.wall ()) (sessions_read read)
        ~build:builder.build
  | Round_host read ->
      Sessions_state.round_host o.sessions ~listed:read.listed
        ~identity:read.identity
  | Has_top -> Sessions_state.has_top o.sessions
  | Round_publish { listing; unconfirmed } ->
      Sessions_state.round_publish o.sessions ~now:(e.wall ()) ~rows:listing.rows
        ~top:listing.top ~unconfirmed
  | Round_started -> Sessions_state.round_started o.sessions
  | Round_finished -> Sessions_state.round_finished o.sessions
  | Set_extras x ->
      Sessions_state.set_extras o.sessions ?update:x.update
        ?session_requests:x.session_requests
        ?agent_mail_consent:x.agent_mail_consent
        ?forge_watch_requests:x.forge_watch_requests ?forge_watch:x.forge_watch ()
  | Purge_board_signals live ->
      let next, _ =
        Signals.discard_if o.signals (fun reference created ->
            match List.assoc_opt reference.Signal_bus.id live with
            | Some c -> c <> created
            | None -> true)
      in
      o.signals <- next
  | Idle_facts inc ->
      let wall = e.wall () and mono = e.mono () in
      {
        idle_since = Event_state.idle_since o.events inc ~wall ~mono;
        idle_generation = Event_state.idle_generation o.events inc ~wall ~mono;
        turn = Event_state.current_type o.events inc;
      }
  | Still_idle { name; generation } ->
      Event_state.still_idle o.events ~name generation
  | Open_record { session; identity; command } ->
      Open_queue.record o.opens ~now:(e.wall ()) ~session ~identity command
  | Open_discard { family; session; identity } ->
      Open_queue.discard o.opens ~now:(e.wall ()) family ~session ~identity
  | Control_opens -> Open_queue.control_snapshot o.opens ~now:(e.wall ())
  | Open_snapshot live -> Open_queue.snapshot o.opens ~now:(e.wall ()) ~live
  | Open_document build -> Open_queue.record_document o.opens ~now:(e.wall ()) build
  | Open_targets session -> Open_queue.document_targets o.opens ~session
  | Board_updated { envelope; identity; name; refresh } -> (
      (* [_publish_board_update]: the signal, then an agent write's refresh, with no await between *)
      match Signals.publish o.signals envelope ~identity with
      | Ok next ->
          o.signals <- next;
          if refresh then
            ignore
              (Open_queue.record o.opens ~now:(e.wall ()) ~session:name ~identity
                 Open_queue.Board_refresh);
          true
      | Error Signal_bus.Invalid_signal -> false)

let owner t =
  let rec loop () =
    let (Message (request, reply)) = Eio.Stream.take t.inbox in
    (* an exception of the pure step goes back to the caller, never ends the
       owner *)
    let answer =
      match handle t request with
      | v -> Ok v
      | exception (Eio.Cancel.Cancelled _ as c) -> raise c
      | exception exn -> Error exn
    in
    Eio.Promise.resolve reply answer;
    loop ()
  in
  loop ()

let call t request =
  if not t.running then raise Shut_down;
  let promise, resolver = Eio.Promise.create () in
  Eio.Stream.add t.inbox (Message (request, resolver));
  match Eio.Promise.await promise with Ok v -> v | Error exn -> raise exn

let wait t ~seconds ~wait_complete =
  let ticket, start = call t Ask_round in
  let answered () = call t (Answered { ticket; start; seconds; wait_complete }) in
  if seconds > 0. then
    while not (answered ()) do
      t.effects.sleep 0.05
    done

(* [_read_host] with its bookkeeping ([SessionsState.read]). *)
let read t key =
  call t (Begin_read key);
  match t.effects.read_host () with
  | r ->
      call t (End_read key);
      r
  | exception (Eio.Cancel.Cancelled _ as c) ->
      (* the hub is stopping: the owner is cancelled with this fiber *)
      raise c
  | exception exn ->
      call t (End_read key);
      raise exn

let read_loop t (module P : PRODUCER) =
  let rec loop () =
    Flag.wait t.read_wanted;
    (match
       let r = read t "request" in
       call t (Membership { read = r; builder = P.membership r.raw })
     with
    | () -> ()
    | exception (Eio.Cancel.Cancelled _ as c) -> raise c
    | exception exn ->
        t.effects.log ("sessions: host read: " ^ Printexc.to_string exn));
    loop ()
  in
  loop ()

let sessions_round t (module P : PRODUCER) =
  let r = read t "round" in
  if r.listed then call t (Round_host r);
  call t (Membership { read = r; builder = P.membership r.raw });
  if r.listed || not (call t Has_top) then begin
    let listing = P.round r in
    if listing.listed || not (call t Has_top) then
      call t (Round_publish { listing; unconfirmed = P.unconfirmed () })
  end

(* [read_extras]: one read at a time, beside the round; a failure keeps the
   last values and never stops a listing. *)
let read_extras t ~sw ~running (module P : PRODUCER) =
  match !running with
  | Some p -> p
  | None ->
      let p, r = Eio.Promise.create () in
      running := Some p;
      Eio.Fiber.fork ~sw (fun () ->
          (match P.extras () with
          | x ->
              (try call t (Set_extras x)
               with Shut_down when not t.running -> ())
          | exception (Eio.Cancel.Cancelled _ as c) -> raise c
          | exception exn ->
              t.effects.log ("sessions: extras: " ^ Printexc.to_string exn));
          running := None;
          Eio.Promise.resolve r ());
      p

let host_silent_after = Sessions_state.host_silent_after

let round_loop t ~sw ~snapshot_every (module P : PRODUCER) =
  let running = ref None in
  let exception Stopped in
  let call_round request =
    try call t request with Shut_down when not t.running -> raise Stopped
  in
  let rec loop () =
    Eio.Fiber.first
      (fun () -> Flag.wait t.wanted)
      (fun () -> t.effects.sleep snapshot_every);
    call_round Round_started;
    let extras = read_extras t ~sw ~running (module P) in
    (match sessions_round t (module P) with
    | () ->
        (* the round waits for the extras at most HOST_SILENT_AFTER *)
        Eio.Fiber.first
          (fun () -> Eio.Promise.await extras)
          (fun () -> t.effects.sleep host_silent_after)
    | exception (Eio.Cancel.Cancelled _ as c) -> raise c
    | exception exn ->
        t.effects.log ("snapshot loop: " ^ Printexc.to_string exn));
    call_round Round_finished;
    loop ()
  in
  try loop () with Stopped -> ()

let start ~sw ?producer ?(snapshot_every = 10.) t =
  if t.running then invalid_arg "Front_state.start: started twice";
  t.running <- true;
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Eio.Fiber.first
        (fun () -> Eio.Promise.await (fst t.stop))
        (fun () ->
          Eio.Fiber.all
            ((fun () -> owner t)
            ::
            (match producer with
            | None -> []
            | Some p ->
                [
                  (fun () -> read_loop t p);
                  (fun () ->
                    Eio.Switch.run (fun sw -> round_loop t ~sw ~snapshot_every p));
                ])));
      `Stop_daemon)

let shutdown t =
  if t.running then begin
    t.running <- false;
    ignore (Eio.Promise.try_resolve (snd t.stop) ())
  end
