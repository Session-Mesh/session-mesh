(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let keep = 20
let ttl = 12.

type command = Board_open | Board_refresh | Demo_open of string option
type family = Board | Demo

type transient = {
  command : command;
  session : string;
  seq : int;
  at : float;
  identity : float;
}

type entry = Transient of transient | Document of { seq : int; json : Yojson.Safe.t }
type t = { mutable entries : entry list; mutable next : int }

let create ~now = { entries = []; next = int_of_float (now *. 1000.) }

let next t =
  let seq = t.next in
  t.next <- seq + 1;
  seq

let kind_of = function
  | Board_open -> "board-open"
  | Board_refresh -> "board-refresh"
  | Demo_open _ -> "demo-scene-open"

(* the command's kind, for the per-kind tests of opens.py *)
let same_kind a b =
  match (a, b) with
  | Board_open, Board_open | Board_refresh, Board_refresh -> true
  | Demo_open _, Demo_open _ -> true
  | (Board_open | Board_refresh | Demo_open _), _ -> false

(* del OPENS[:-KEEP_OPENS] *)
let trim entries =
  let n = List.length entries in
  if n <= keep then entries else List.filteri (fun i _ -> i >= n - keep) entries

(* _prune(now, live) *)
let prune t ~now ~live =
  let alive = function
    | Document _ -> true
    | Transient e -> (
        now -. e.at < ttl
        &&
        match live with
        | None -> true
        | Some live -> (
            (* a dict: the last of a name wins *)
            match
              List.fold_left
                (fun found (name, created) ->
                  if name = e.session then Some created else found)
                None live
            with
            | Some created -> created = e.identity
            | None -> false))
  in
  t.entries <- trim (List.filter alive t.entries)

let record t ~now ~session ~identity command =
  prune t ~now ~live:None;
  let duplicate =
    match command with
    | Demo_open (Some _) -> false
    | Board_open | Board_refresh | Demo_open None ->
        List.exists
          (function
            | Transient e ->
                same_kind e.command command && e.session = session
                && e.identity = identity
                && (match e.command with
                   | Demo_open d -> d = None
                   | Board_open | Board_refresh -> true)
            | Document _ -> false)
          t.entries
  in
  if duplicate then false
  else begin
    t.entries <-
      List.filter
        (function
          | Transient e -> not (same_kind e.command command && e.session = session)
          | Document _ -> true)
        t.entries;
    let seq = next t in
    t.entries <- t.entries @ [ Transient { command; session; seq; at = now; identity } ];
    prune t ~now ~live:None;
    true
  end

let record_document t ~now build =
  (* api_open: _prune(), the append, then del OPENS[:-KEEP_OPENS] *)
  prune t ~now ~live:None;
  let seq = next t in
  t.entries <- trim (t.entries @ [ Document { seq; json = build seq } ])

let document_targets t ~session =
  (* [{e["target"] for e in OPENS if e["session"] == session}]; a transient command has no
     target: Python raises KeyError there (a 500 while one is queued for the session), here it
     adds none *)
  List.filter_map
    (function
      | Document { json = `Assoc fields; _ } -> (
          match (List.assoc_opt "session" fields, List.assoc_opt "target" fields) with
          | Some (`String s), Some (`String target) when s = session -> Some target
          | _ -> None)
      | Document _ | Transient _ -> None)
    t.entries

let discard t ~now family ~session ~identity =
  let in_family = function
    | Board_open | Board_refresh -> family = Board
    | Demo_open _ -> family = Demo
  in
  t.entries <-
    List.filter
      (function
        | Transient e ->
            not
              (in_family e.command && e.session = session
              && match identity with None -> true | Some i -> e.identity = i)
        | Document _ -> true)
      t.entries;
  prune t ~now ~live:None

let to_json ?(identity = false) = function
  | Document { json; _ } -> json
  | Transient e ->
      `Assoc
        ([
           ("kind", `String (kind_of e.command));
           ("session", `String e.session);
           ("seq", `Int e.seq);
           ("at", `Float e.at);
         ]
        @ (if identity then [ ("identity", `Float e.identity) ] else [])
        @
        match e.command with
        | Demo_open (Some d) -> [ ("demo_id", `String d) ]
        | Demo_open None | Board_open | Board_refresh -> [])

let control_snapshot t ~now =
  prune t ~now ~live:None;
  List.map (to_json ~identity:true) t.entries

let snapshot t ~now ~live =
  prune t ~now ~live;
  List.map to_json t.entries
