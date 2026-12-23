(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* One producer per front. A slow page holds one previous frame and observes
   the newest projection once its bounded WebSocket send queue drains. *)
type t = {
  instance : string;
  dirty : Eio.Condition.t;
  published : Eio.Condition.t;
  mutable pending : bool;
  mutable subscribers : int;
  mutable started : int;
  mutable fresh_clock : bool;
  mutable sequence : int;
  mutable latest : ((string * Yojson.Safe.t) list * Ws_frame.Out.data Ws_frame.Out.t) option;
}

let notify t =
  t.pending <- true;
  Eio.Condition.broadcast t.dirty

let snapshot t ~fresh_clock ~now fields =
  match t.latest with
  | Some (previous, frame) when previous = fields && not fresh_clock ->
      Some (previous, frame)
  | previous ->
      (* Keep the same fields object for unchanged content. New subscribers
         receive a fresh server clock without waking the other pages' UI. *)
      let fields = match previous with
        | Some (old, _) when old = fields -> old
        | _ -> fields in
      let json = `Assoc (("type", `String "control") :: ("instance", `String t.instance) ::
                         ("now", `Float now) :: fields) in
      Option.map (fun frame -> fields, frame)
        (Result.to_option (Ws_frame.Out.text (Yojson.Safe.to_string json)))

let start ~sw ~clock read =
  let t = {
    instance = Cstruct.to_hex_string (Cstruct.of_string (Front_state_effects.random_bytes 16));
    dirty = Eio.Condition.create ();
    published = Eio.Condition.create ();
    pending = false;
    subscribers = 0;
    started = 0;
    fresh_clock = false;
    sequence = 0;
    latest = None;
  } in
  let rec run () =
    if t.subscribers = 0 then (
      t.latest <- None;
      Eio.Condition.await_no_mutex t.dirty)
    else if t.pending then (
      t.pending <- false;
      t.started <- t.started + 1;
      let fresh_clock = t.fresh_clock in
      t.fresh_clock <- false;
      (* The browser estimates its server clock offset from this timestamp.
         Read the stores first so their latency does not shift its replay cutoff. *)
      t.latest <- (try
        let fields = read () in
        snapshot t ~fresh_clock ~now:(Wall_clock.now ()) fields
      with
        | Eio.Cancel.Cancelled _ as cancelled -> raise cancelled
        | exn ->
            prerr_endline ("control events: " ^ Printexc.to_string exn);
            None);
      t.sequence <- t.sequence + 1;
      Eio.Condition.broadcast t.published)
    else (
      Eio.Fiber.first (fun () -> Eio.Condition.await_no_mutex t.dirty)
        (fun () -> Eio.Time.sleep clock 2.; t.pending <- true));
    run ()
  in
  Eio.Fiber.fork_daemon ~sw run;
  t

let serve t ws =
  let initial = t.started in
  t.fresh_clock <- true;
  t.subscribers <- t.subscribers + 1;
  notify t;
  let rec deliver last sequence =
    while sequence >= t.sequence do Eio.Condition.await_no_mutex t.published done;
    let current = t.sequence in
    match t.latest with
    | None -> Ws_close.Internal_error
    | Some (fields, _) when Option.fold ~none:false ~some:((==) fields) last ->
        deliver last current
    | Some (fields, frame) ->
        match Ws_conn.send ws frame with
        | Error _ -> Ws_close.Normal
        | Ok () -> deliver (Some fields) current
  in
  Fun.protect ~finally:(fun () ->
      t.subscribers <- t.subscribers - 1;
      if t.subscribers = 0 then notify t)
    (fun () -> Eio.Fiber.first (fun () -> deliver None initial)
       (fun () -> match Ws_conn.receive ws with
         | Ok _ -> Ws_close.Protocol_error | Error _ -> Ws_close.Normal))

let after_write t request response =
  match response, Http.Request.meth request with
  | `Response (head, _), (`POST | `PUT | `DELETE | `PATCH) ->
      let status = Http.Status.to_int (Http.Response.status head) in
      if status >= 200 && status < 300 && t.subscribers > 0 then (
        match Request_target.parse (Http.Request.resource request) with
        | Error `Bad_target -> ()
        | Ok target ->
            let path = Request_target.path target in
            if path = "/api/open" ||
               List.exists (fun prefix -> String.starts_with ~prefix path)
                 [ "/api/board/"; "/api/demo-scene/"; "/api/agent-mail/";
                   "/api/session-actions/"; "/api/forge-watch/" ]
            then notify t)
  | _ -> ()
