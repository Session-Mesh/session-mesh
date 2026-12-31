(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* One independently scheduled reader per field, shared by every page.
   A slow page observes the latest value once its bounded send queue drains. *)
type source = {
  dirty : Eio.Condition.t;
  published : Eio.Condition.t;
  mutable pending : bool;
  mutable subscribers : int;
  mutable started : int;
  mutable fresh_clock : bool;
  mutable sequence : int;
  mutable latest : ((string * Yojson.Safe.t) list * Ws_frame.Out.data Ws_frame.Out.t) option;
}

type t = source list

let wake t =
  t.pending <- true;
  Eio.Condition.broadcast t.dirty

let notify sources = List.iter wake sources

let snapshot t ~instance ~fresh_clock ~now fields =
  match t.latest with
  | Some (previous, frame) when previous = fields && not fresh_clock ->
      Some (previous, frame)
  | previous ->
      (* Keep the same fields object for unchanged content. New subscribers
         receive a fresh server clock without waking the other pages' UI. *)
      let fields = match previous with
        | Some (old, _) when old = fields -> old
        | _ -> fields in
      let json = `Assoc (("type", `String "control") :: ("instance", `String instance) ::
                         ("now", `Float now) :: fields) in
      Option.map (fun frame -> fields, frame)
        (Result.to_option (Ws_frame.Out.text (Yojson.Safe.to_string json)))

let start_source ~sw ~clock ~instance (name, read) =
  let t = {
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
      let fields = (try
        match read () with Some value -> [ name, value ] | None -> []
      with
        | Eio.Cancel.Cancelled _ as cancelled -> raise cancelled
        | exn ->
            prerr_endline ("control events: " ^ Printexc.to_string exn);
            []) in
      t.latest <- snapshot t ~instance ~fresh_clock ~now:(Wall_clock.now ()) fields;
      t.sequence <- t.sequence + 1;
      Eio.Condition.broadcast t.published)
    else (
      Eio.Fiber.first (fun () -> Eio.Condition.await_no_mutex t.dirty)
        (fun () -> Eio.Time.sleep clock 2.; t.pending <- true));
    run ()
  in
  Eio.Fiber.fork_daemon ~sw run;
  t

let start ~sw ~clock readers =
  let instance = Cstruct.to_hex_string (Cstruct.of_string (Front_state_effects.random_bytes 16)) in
  List.map (start_source ~sw ~clock ~instance) readers

let deliver t ws initial =
  let rec deliver last sequence =
    while sequence >= t.sequence do Eio.Condition.await_no_mutex t.published done;
    let current = t.sequence in
    match t.latest with
    | None -> deliver last current
    | Some (fields, _) when Option.fold ~none:false ~some:((==) fields) last ->
        deliver last current
    | Some (fields, frame) ->
        match Ws_conn.send ws frame with
        | Error _ -> Ws_close.Normal
        | Ok () -> deliver (Some fields) current
  in
  deliver None initial

let serve sources ws =
  let subscriptions = List.map (fun t ->
    let initial = t.started in
    t.fresh_clock <- true;
    t.subscribers <- t.subscribers + 1;
    wake t;
    t, initial) sources in
  Fun.protect ~finally:(fun () ->
      List.iter (fun (t, _) ->
        t.subscribers <- t.subscribers - 1;
        if t.subscribers = 0 then wake t) subscriptions)
    (fun () -> Eio.Fiber.any
      ((fun () -> match Ws_conn.receive ws with
        | Ok _ -> Ws_close.Protocol_error | Error _ -> Ws_close.Normal) ::
       List.map (fun (t, initial) () -> deliver t ws initial) subscriptions))

let after_write t request response =
  match response, Http.Request.meth request with
  | `Response (head, _), (`POST | `PUT | `DELETE | `PATCH) ->
      let status = Http.Status.to_int (Http.Response.status head) in
      if status >= 200 && status < 300 && List.exists (fun source -> source.subscribers > 0) t then (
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
