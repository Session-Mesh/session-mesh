(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Elevation = G5_config_route.Elevation

type effects = { mono : unit -> float; log : string -> unit }

type launch = {
  settings : Launch_settings.t;
  revision : Launch_settings.revision option;
}

type options = {
  stored : Launch_settings.options;
  revision : Launch_settings.revision option;
  error : string option;
}

type owner = G5_config_route.Owner.t

type _ request =
  | Seconds_left : {
      binding : G5_config_route.Binding.t;
      cookie : string option;
    }
      -> int request
  | Elevate : {
      owner : owner;
      binding : G5_config_route.Binding.t;
      secret : string;
      nonce : string;
      https : bool;
      body : (string * Yojson.Safe.t) list;
    }
      -> G5_http.reply request
  | Revoke : {
      owner : owner;
      cookie : string option;
      body : (string * Yojson.Safe.t) list;
    }
      -> G5_http.reply request
  | Require : {
      binding : G5_config_route.Binding.t;
      cookie : string option;
    }
      -> (G5_config_route.Elevation.active, G5_http.reply) result request
  | Clear_elevations : unit request
  | Launch : launch request
  | Set_launch : launch -> unit request
  | Options : options request
  | Set_options : options -> unit request

type message =
  | Message : 'a request * ('a, exn) result Eio.Promise.u -> message

(* What only the owner fiber touches. *)
type owned = {
  mutable elevation : Elevation.t;
  mutable launch : launch;
  mutable options : options;
}

type t = {
  effects : effects;
  owned : owned;
  inbox : message Eio.Stream.t;
  lock : Eio.Mutex.t;
  mutable running : bool;
  stop : unit Eio.Promise.t * unit Eio.Promise.u;
}

exception Shut_down

let create effects ~launch ~options =
  {
    effects;
    owned = { elevation = Elevation.create (); launch; options };
    inbox = Eio.Stream.create max_int;
    lock = Eio.Mutex.create ();
    running = false;
    stop = Eio.Promise.create ();
  }

(* The owner's step: pure work on the owned values. *)
let handle : type a. t -> a request -> a =
 fun t request ->
  let o = t.owned in
  match request with
  | Seconds_left { binding; cookie } ->
      Elevation.seconds_left o.elevation ~now:(t.effects.mono ()) ~binding
        ~cookie
  | Elevate { owner; binding; secret; nonce; https; body } ->
      Elevation.elevate o.elevation owner ~now:(t.effects.mono ()) ~binding
        ~secret
        ~new_nonce:(fun () -> nonce)
        ~https ~body
  | Revoke { owner; cookie; body } ->
      Elevation.revoke o.elevation owner ~cookie ~body
  | Require { binding; cookie } ->
      Elevation.require o.elevation ~now:(t.effects.mono ()) ~binding ~cookie
  | Clear_elevations -> o.elevation <- Elevation.create ()
  | Launch -> o.launch
  | Set_launch l -> o.launch <- l
  | Options -> o.options
  | Set_options x -> o.options <- x

let owner t =
  let rec loop () =
    let (Message (request, reply)) = Eio.Stream.take t.inbox in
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

let start ~sw t =
  if t.running then invalid_arg "Front_config.start: started twice";
  t.running <- true;
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Eio.Fiber.first
        (fun () -> Eio.Promise.await (fst t.stop))
        (fun () -> owner t);
      `Stop_daemon)

let shutdown t =
  if t.running then begin
    t.running <- false;
    ignore (Eio.Promise.try_resolve (snd t.stop) ())
  end

(* Eio.Mutex.use_rw would poison the lock on an exception: lock and unlock
   by hand, so that a failed write leaves it usable *)
let with_write_lock t f =
  Eio.Mutex.lock t.lock;
  Fun.protect
    ~finally:(fun () -> Eio.Mutex.unlock t.lock)
    (fun () -> Eio.Cancel.protect f)
